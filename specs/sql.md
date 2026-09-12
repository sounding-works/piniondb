# SkipprDB SQL (DataFusion + Ballista)

Normative. Parent: [skipprdb.md](./skipprdb.md). Indexes: [indexes.md](./indexes.md). Engine: [engine.md](./engine.md). Wire: [datapath.md](./datapath.md).

SkipprDB has **two languages**: the KV ops (Get / Put / Delete / Increment / Transact / Query) and **SQL**. SQL is **native SkipprDB**, not a product-only front and not a second database.

The SQL engine is **DataFusion** (logical/physical plan, expression eval) plus **Ballista** (distributed scheduler + executors). **Reads catch up; writes pin.** Indexed `pk =` / Query fragments run `query(QuerySpec)` or Get on a **non-primary** Ready host after WALFill/WALPull ([write-read.md](./write-read.md) §3). DataFusion residual **MUST** run on that same fragment executor. **MUST NOT** pin SQL to the write primary to skip catch-up. Unindexed Scan is the same rule, scattered. Ballista **MUST** run when the plan needs more than one owner (unindexed Scan, `GROUP BY` that is not a local tree order, unconstrained `JOIN`, global `ORDER BY`).

**MUST NOT** a SQL planner on the write ACK path. **MUST NOT** a SQL string on `CoreCommand`. **MUST NOT** DuckDB as the SkipprDB SQL engine. **MUST NOT** PartiQL. **MUST NOT** a second Ballista/DF stack in a product wrap — fronts **expose** this SQL.

**MUST NOT** SkipprDB SQL over a lake catalog. **MUST NOT** a second SQL product sharing this planner, catalog, Ballista cluster, or ACK path. **MUST NOT** federated JOIN of live KV with a lake on the write ACK path (or as v1).

## 1. Lowering

| SQL | Physical |
|-----|----------|
| `WHERE pk = ?` (full identity) | Get on a caught-up **non-primary** replica of that item owner ([write-read.md](./write-read.md) §3) |
| `WHERE pk = ?` plus sort-key prefix / `BETWEEN` / `BEGINS WITH` / `ORDER BY` sort key | `query(QuerySpec)` on a caught-up **non-primary** replica of that owner. `ORDER BY … DESC` ⇒ `forward == false` |
| `SELECT a, b` | `QuerySpec.project` / `get(project)` those DocumentPaths. `SELECT *` ⇒ `project: None` |
| `WHERE` a secondary hash key | `query(QuerySpec)` on a caught-up **non-primary** replica of that index owner. `SELECT` / `WHERE` a non-key path sets `fetch_item` (Get item after posting). Key-only `SELECT` of posting keys does not. |
| Unindexed `WHERE` / `SELECT *` / `count(*)` of a table | Ballista **scatter**: one fragment per distinct `(host, core)` in `slot_owners` ([§1.2](#12-scatter-grain)); each fragment is `query(QuerySpec)` with empty hash key (that owner’s tree for this `table_id`; `filter` pushed) |
| `UPDATE … SET n = n + 1 WHERE …` | Collect identities ([§1.3](#13-mutations-collect-then-transact)), then Transact `PathOp::Increment` when the node is (or will be created as) `i64`; not Get+Put. Stored `f64` / decimal ⇒ fail closed. `RETURNING` ⇒ `AllNew` (or `UpdatedNew` if only that path); without ⇒ `None` |
| `UPDATE … SET path = literal …` | Collect identities, then Transact `PathOp::Set` (not Get+Put of the whole document). `RETURNING` same as above |
| `INSERT` | Transact Put (Predicate if extra `AND` conjuncts). `RETURNING` ⇒ `AllNew`; without ⇒ `None` |
| `DELETE WHERE …` | Collect identities, then Transact Delete (write `Predicate` = closed `WHERE`). `RETURNING` ⇒ `AllOld`; without ⇒ `None` |
| `JOIN … WHERE left.pk = ?` | Nested-loop: left cursor + point Gets |
| `JOIN` with no pk predicate | Ballista hash or sort-merge shuffle |
| `GROUP BY` / window / global `ORDER BY` | Push local tree order; shuffle the rest |

Scatter, shuffle, and JOIN **reads** **MUST NOT** be advertised as one linearizable table snapshot. Query/`SELECT` pagination is per-item as of serve time: later pages **MAY** see later Commits. **MUST NOT** a SQL snapshot LSN. **MUST NOT** `OFFSET` skip-N in the engine (key resume via `QuerySpec.start_after`). `pk =` SQL **MUST** be one partition (linearizable for that key once the replica is caught up). **MUST NOT** pin that Get to the write primary.

### 1.1 Predicate pushdown (one path)

The planner (DataFusion, **off** the owner CAS loop) **MUST** split `WHERE` into three layers. **MUST NOT** a second Filter implementation as the happy path.

```text
1. Key bounds     → QuerySpec.key + sort_eq_prefix + SortOp
                    (tree seek; skip leaves that cannot match)
2. Closed AST     → QuerySpec.filter  (same Predicate as writes)
                    conjuncts this AST can express; eval while walking
3. Residual       → DataFusion on rows that already survived (1)+(2)
                    only what Predicate cannot represent (casts, JOIN
                    residuals, set index e.g. `tags[0] = 'bar'`,
                    functions outside the closed set)
```

Examples:

- `WHERE pk = ? AND sk BEGINS WITH ?` → layer 1 only.
- `WHERE pk = ? AND address.city = ?` → layer 1 hash + layer 2 `Cmp`.
- `WHERE status = 'open'` (no index) → scatter + layer 2 on each owner (not shuffle every row then filter).
- `WHERE lower(name) = ?` if `lower` is not in `Predicate` → layer 3 residual **after** any key/Predicate push.
- `WHERE array_has(tags, 'x')` / `CONTAINS` on `SS`/`NS`/`BS` (or substring on `S`) → layer 2 `Contains`.
- `WHERE size(tags) = 3` on a set → layer 2 `Size`.
- `WHERE tags[0] = 'bar'` on `SS`/`NS`/`BS` → layer 3 residual on the Arrow `LIST` view (stored compact order). **MUST NOT** lower to DocumentPath / `Predicate`.

**MUST** push every conjunct that `Predicate` / `SortOp` can express. **MUST NOT** plan “scan the partition, DF-filter everything” when layer 1 or 2 applies. Residual DF **MUST** still walk the binary document / Arrow view of it — **MUST NOT** JSON parse. **MUST NOT** a SQL string on `CoreCommand`.

Unindexed Scan still scatters **every distinct owner** ([§1.2](#12-scatter-grain)); pushdown shrinks **bytes shuffled**, not the set of owners. Faster scatter = index it, then layer 1.

**MUST NOT** send read fragments (Get, Query, Scan, DF residual) only to write primaries. For each fragment owner, pick a **non-primary** Ready host, **WALFill/WALPull until caught up**, then serve ([write-read.md](./write-read.md) §3). **MUST NOT** pin SQL or `query()` to the write primary as a skip of catch-up. **MUST NOT** Scan gossip `CacheFill`. **MUST NOT** PRVC per Scan row. Faster scatter = index it, push down filters, reduce on the chosen copy, then shuffle tiny leftovers. WAL vote is majority of **N**.

### 1.2 Scatter grain

A **partition** / **owner** is a packed `(host, core)` in `slot_owners`. The 16_384 slots are a **routing map** ([cluster.md](./cluster.md) §2), not Scan tasks.

Unindexed Scan / SQL that cannot pin one hash key **MUST** launch **one** Ballista fragment per **distinct** `(host, core)` that appears in `slot_owners` (every owner that can hold a row of this table, because slot = hash of `hash_key` only). Each fragment **MUST** be `query(QuerySpec)` with empty `hash_key` on a caught-up non-primary replica of **that** owner: walk that process’s tree for this `table_id` only.

**MUST NOT** one fragment per slot (16_384). Two slots with the same packed owner **MUST** share one fragment. `query()` with empty `hash_key` **MUST NOT** itself scatter (it is already one owner). Point `WHERE pk = ?` is still one owner from `hash(pk)`, not this grain.

v1 table Scan is the **primary** tree. A secondary-wide Scan (no hash key on that index) uses the same grain on that index’s slot map (same `slot_owners`, hash of the secondary hash key).

### 1.3 Mutations: collect then Transact

SQL `UPDATE` / `DELETE` / `INSERT` **MUST** collect identities with **`query(QuerySpec)`** — the same page mechanic as `SELECT`: `limit` + `start_after`, residual DF on that page. **MUST NOT** a second collector. **MUST NOT** a SQL string on `CoreCommand`. **MUST NOT** 2PC.

One `query()` page is at most **100** matching identities (`QuerySpec.limit` in `1..=100`). Scatter is still one fragment per owner ([§1.2](#12-scatter-grain)); each fragment pages with that same `limit` / `start_after`.

```text
page = query(spec, start_after, limit)
# matching rows this call, as of serve time; filter + residual already applied
```

**User transaction** (SQL `BEGIN`…`COMMIT`, a single `transact()`): **one** page, **one** `transact`. If that page is full (100) **and** the next `query(limit=1, start_after=last)` is non-empty ⇒ `CeilingExceeded { ceiling: 100 }`, **no** Commit. The error **MUST** say the transaction ceiling was reached and the caller **MUST** supply `LIMIT 100` (`LIMIT` = the ceiling). SQL `UPDATE`/`DELETE` **MUST** accept `LIMIT n` with `n` in `1..=100`. `LIMIT` > 100 ⇒ `CeilingExceeded`. **MUST NOT** Transact a silent prefix of 100. **MUST NOT** map this to `SystemFailure`.

**No user transaction** (standalone `UPDATE`/`DELETE`/`INSERT`…`SELECT`): **roll through** pages until a page is empty:

```text
start = None
loop:
  page = query(spec, start_after=start, limit=100)   # or LIMIT n if the statement has LIMIT n ≤ 100
  if page empty: break
  transact(page)    # new op_id per window; planner, off the ACK path
  start = last key of page
```

A statement `LIMIT n` (`n` in `1..=100`) is **one** window, then stop. No `LIMIT` means every page until empty. **MUST** resume `start_after` the last processed key. **MUST NOT** re-run `WHERE` from the start of the tree (that would re-hit keys that still match — `SET n = n+1 WHERE status = 'open'` would not terminate).

Each window is one Transact (EOS inside the window). Windows are **not** one Commit: crash after window 1 leaves later pages unapplied. A `Conflict` / `Isolated` on a later window **MUST** fail the statement; earlier windows already committed. Retry of the whole statement from the first key **MAY** apply again to keys whose `WHERE` still matches (at-least-once across windows). That is the product promise of a non-transactional multi-row write — **MUST NOT** advertise it as one linearizable statement.

Closed `WHERE` conjuncts **MUST** also be write `Predicate` on each unpublished persist. Residual-only conjuncts are collect-time only. Each collected identity is one `TransactItem`: Put, Delete, or Patch of PathOps. `SET n = n+1, status = 'closed'` is one Patch of two PathOps. **MUST NOT** DF residual as the persist mutation.

`UPDATE a JOIN b` of two user documents: collect identities from the join stream with the same page `limit` (count **item identities**, not join rows). In a user transaction, over the ceiling ⇒ `CeilingExceeded` + `LIMIT 100`. Without a transaction, roll through join pages.

Named keys (`pk IN (…)`): same windows — chunk the identity list in `limit` order, not a second path.

## 2. Where it runs

```text
authenticated front / cargo test: in-process planner
        │  parse + plan   (off the owner CAS loop)
        ▼
Ballista on pre-authenticated fds   ([cluster.md](./cluster.md) §7)
        │  fragments
        ▼
caught-up non-primary replica     DataFusion residual + SkipprDB cursor
        │  CoreCommand Get | Query
        │  (Put / Delete / Increment / Transact still write primary)
        ▼
WAL replica-set ACK           unchanged ([wal.md](./wal.md))
```

**MUST NOT** a public SkipprDB Flight SQL port. **MUST NOT** verify JWTs in SkipprDB (no tenant types). SQL is served through a product wrap or in-process planner. Engine Ballista **MUST** use pre-authenticated fds, same class as the partition ring. **MUST NOT** trust an unauthenticated network as that boundary.

Owner-loop work is still 64-byte commands and DMA trees. Ballista shuffle **MUST NOT** be the Put ACK path. Shuffle TCP is query I/O, not durability.

`cargo test` **MAY** run single-node DataFusion without a Ballista cluster; that is the `pk =` fragment, not a second SQL engine.

## 3. Catalog

SQL `FROM` needs names. SkipprDB **MUST** hold a **named-table catalog**: table name → `table_id` → primary + ≤5 secondaries ([engine.md](./engine.md) `configure`). That is an engine catalog, not a tenant type. A product wrap **MUST** map its names onto a unique catalog name / `table_id`. `hash_key` remains the item pk.

The item value is a typed **Document** ([layout.md](./layout.md) §2.1). `WHERE` **MUST** push down per [§1.1](#11-predicate-pushdown-one-path). Residual value predicates **MUST** run as DataFusion on the **same non-primary fragment executor** that served `query()` / Get, against the binary document / Arrow view, including **nested** `M`/`L` paths and `SS`/`NS`/`BS` as `LIST`. SQL **MUST NOT** flatten the document into top-level columns only. **MUST NOT** wait for a JSON parse. **MUST NOT** run residual on the write primary to skip WALFill. **MUST NOT** set-algebra SQL (`UNION` / `EXCEPT` / `INTERSECT` of set columns) in v1.

## 4. Required tests

Normative inventory. Execution: [verify.md](./verify.md).

- `SELECT a, b` uses QuerySpec.project; copy-out is not the full item
- `ORDER BY sk DESC` with pk uses forward == false
- Indexed Query / DF residual does not pin the write primary to skip catch-up
- SQL `FROM` unknown catalog name ⇒ fail closed (no hash_key table inference)
- Sort-key `ORDER BY` on that pk does not shuffle
- `UPDATE … n = n + 1 WHERE pk = ?` calls Increment once (no Get+Put); stored `f64` / decimal ⇒ fail closed, not DF residual ADD
- `UPDATE … SET status = ? WHERE pk = ?` is PathOp::Set, not Get+Put of the whole item
- `INSERT … RETURNING *` is Put `AllNew`; same INSERT without RETURNING is `None` (no document on ACK)
- `UPDATE t SET n = n+1 WHERE status = 'open'` (no BEGIN): query() pages of 100 with start_after, one transact per page, until empty; Predicate status=open on persist
- That UPDATE does not re-scan WHERE from the start of the tree (would not terminate)
- `DELETE WHERE foo = 'bar'` inside BEGIN with 101 matches ⇒ CeilingExceeded { ceiling: 100 }, message supply LIMIT 100, no Commit, not SystemFailure
- `UPDATE … LIMIT 100` inside BEGIN with 101 matches: Transact 100, does not error (user LIMIT); LIMIT 101 ⇒ CeilingExceeded
- `UPDATE a JOIN b SET a.x = b.y` with two named pks is one Transact of those items
- Standalone UPDATE LIMIT 50 is one window of 50 then stop
- SELECT without LIMIT is the same query() page loop (limit 100 + start_after) without transact
- query() / SQL/DF mutation collect share QuerySpec; not a second collector
- Unindexed `SELECT count(*)` scatters one fragment per distinct `(host, core)` in `slot_owners`; result **MUST NOT** be labeled linearizable
- Unindexed Scan does not launch 16_384 fragments (one per slot)
- Two slots with the same packed owner share one Scan fragment
- Unindexed Scan does not send Primary Read Version Check
- Scan picks a non-primary replica, waits WALFill/WALPull until caught up, then walks; does not Scan the write primary as a skip
- Scan of a gossip `CacheFill` copy is unrepresentable
- `JOIN` without pk predicate uses Ballista shuffle; with `left.pk = ?` uses nested-loop Gets
- SQL string never appears on `CoreCommand`
- Planner does not run on the Put ACK path
- SQL `WHERE pk = ? AND attr = ?` (non-key) uses QuerySpec.filter; does not scan then DF-only filter
- SQL `WHERE sk BEGINS WITH ?` with pk uses SortOp::BeginsWith; does not post-filter a full pk range
- Query page 2 after a Commit MAY include the new row; no snapshot LSN
- `start_after` resumes exclusive; engine OFFSET skip-N is unrepresentable
- SQL `WHERE address.city = ?` / `SELECT items[0].sku` filters nested paths without JSON or a flatten pass
- Secondary `SELECT *` / non-key `WHERE` sets `fetch_item`; Isolated item Get fails the Query closed; item KeyNotFound omits the row
- Secondary `SELECT` of posting keys only does not Get the item
- SQL `WHERE array_has(tags, 'x')` / `CONTAINS` on `SS`/`NS`/`BS` uses Predicate::Contains; does not DF-filter the set
- SQL `WHERE size(tags) = n` on a set uses Predicate::Size
- SQL `WHERE tags[0] = 'bar'` on `SS` is DF residual on LIST (compact order); does not DocumentPath / Predicate
- Duplicate members in an encoded `SS`/`NS`/`BS` ⇒ SystemFailure
- Set-algebra SQL (UNION/EXCEPT/INTERSECT of set columns) is unrepresentable in v1
- Product wrap SQL uses this engine (no second DF/Ballista)
- A public SkipprDB Flight SQL listener is unrepresentable
- JWT verify in SkipprDB is unrepresentable
- Ballista on an unauthenticated fd is rejected
- SkipprDB SQL is not a lake catalog; federated JOIN of the two is unrepresentable on ACK
- One Ballista process serving both the SkipprDB catalog and a lake catalog is unrepresentable
