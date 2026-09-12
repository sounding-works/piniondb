# SkipprDB indexes and Query

Normative. Parent: [skipprdb.md](./skipprdb.md). WAL: [wal.md](./wal.md).

v1 **MUST** ship a **primary index** plus **at most five secondaries**. A table/front that needs more secondaries **MUST** fail closed at configure.

Every index — primary and each secondary — **MUST** support a **hash key** and an optional **sort key**. The sort key is part of that index’s key schema. It **MAY** be a **composite**: an ordered tuple `(sk1, sk2, …)` that is still **one** B-tree order. **MUST NOT** count a sort key (or any of its components) toward the five. **MUST NOT** a “colocated secondary” type (that was the sort key). **MUST NOT** an extra tree per component.

Use **primary index** and **secondary** (owner = `hash(that index’s hash key)`). **Item owner** vs **index owner**.

## 1. Key schema (every index)

```text
index = (hash_key, sort_key?)
sort_key = (sk1 [, sk2, …])     # one order; v1 ≤ 8 components
```

- **Hash key** (required): one byte string (`EngineKey.hash_key`). Owner = `hash(hash_key)` → `(host, core)` ([cluster.md](./cluster.md)). Point Query with that hash key hits **one** owner. **MUST NOT** a composite hash key in v1 (that would split owners).
- **Sort key** (optional): ordered tuple of byte components (`EngineKey.sort_key`, **one** B-tree). Query with hash key plus a **left prefix** of that tuple (`=`, `begins_with`, `between` on the last constrained component) **MUST** walk that tree. `pk + (sk1, sk2)` is this. `pk + sk2` **without** `sk1` **MUST NOT** use this tree (fail closed or a **different** index). Absent sort key ⇒ the tree is ordered by hash key then item identity ([§3](#3-secondary)).

Components are bytes. Tree encoding **MUST** be the length-prefixed **`EngineKey`** encoding in [layout.md](./layout.md) §1 (**MUST NOT** a separator that lets `a|b` collide with `ab`). Query that names a prefix **MUST** seek that prefix; later unconstrained components are a range over all values. v1 ceiling **8** components per index (fixed; **MUST NOT** an env knob). A front **MAY** concatenate into one component instead; that is the same tree.

A front with a single user `key` and no sort is hash-key-only (sort key omitted).

**MUST NOT** treat the sort key (or a component) as a second index. **MUST NOT** require a secondary to get a range on a prefix of the primary’s sort key. **MUST NOT** N trees for N sort-key components.

## 2. Primary index

**Item owner** = `hash(pk)` where `pk` is the primary hash key. B-tree on `(pk, sk1 [, sk2, …])` (or `(pk)` if no sort key). **Leaves are the 4K DMA item pages.** Query with `pk` and a **prefix** of the sort-key tuple **MUST** walk this tree. The hash directory is **not** this index; it only answers point Get / “is this leaf resident.”

## 3. Secondary

A secondary is an extra index: its own hash key (and optional sort key), skinny B-tree of postings. **≤5** of these. It does **not** own the document.

**Index owner** = `hash(secondary_hash_key)` → `(host, core)`. Same kind of pinned core as an item owner; **not** a voter extra.

Tree key **MUST** be unique per item so Put can delete the old posting:

```text
(table_id, secondary_hash_key, [sk1, sk2, …], pk, [primary sk…])
```

Query order is `(secondary_hash_key, sk1, sk2, …)` (then item identity).

v1 postings are **KEYS_ONLY**: `(secondary hash/sort keys, pk, [primary sk…])`. **MUST NOT** copy the item document onto the index WAL. ALL / `SELECT` non-key paths **MUST** `fetch_item` then [project](./engine.md#projection). **MUST NOT** a projection-type enum on the engine.

**Future consideration (not v1):** INCLUDE-on-index — covering attributes on the posting so Query can skip `fetch_item` for those paths. v1 **MUST NOT**. When it lands it is extra posting bytes on the index WAL, still not a projection-type enum and still **MUST NOT** a copy of the whole item.

If a secondary’s hash key **is** the item `pk`, `hash(pk)` is the item owner: postings ride the **item WAL** (no second replica set). That is still **one of the five** — it is an extra tree, not a sort-key component (alternate order on the same partition). Want `pk + (sk1, sk2)` with no extra tree? That is a **composite sort key** on this index ([§1](#1-key-schema-every-index)). Want `pk + sk2` without `sk1`? That **is** a different index (or unindexed).

If the secondary hash key is some other attribute, the index owner is a different partition: the item unpublished **and** the index unpublished **MUST** persist **in parallel**. **Coordinator Commit** is the only decision ([wal.md](./wal.md) §3). The index owner **MUST NOT** persist a Commit. Query/Get on that index **MUST** CommitLookup the coordinator before serving or skipping unpublished ([wal.md](./wal.md) §3.1).

### 3.1 Add / drop / backfill

`configure` that **adds** a secondary **MUST** start backfill **automatically** (no client job opcode required).

Backfill is **not** Transact. The items are already committed. **MUST NOT** a coordinator Commit among item owners. **MUST NOT** `session_id`. **MUST NOT** bump item version. **MUST NOT** a client `query()` / `transact()` page loop as the driver.

It is **internal replay with a durable cursor**, then **WAL sync**:

1. Each **item owner** walks its **primary tree** for that `table_id` on the owner loop. Durable cursor on that owner’s WAL: `(table_id, secondary_ordinal, last EngineKey)`. Crash resumes from the cursor. **MUST NOT** require a client token.
2. For each live item: extract KEYS_ONLY posting bytes. Matching posting already on the index ⇒ skip (idempotent). Else append a **posting command record** on the index-owner WAL (same posting bytes as a live Put’s index half) and persist **quorum of N**. Apply into the index tree after that persist. The source item’s Commit already exists; this posting is derived. **MUST NOT** Transact unpublished + coordinator Commit for the posting.
3. **WAL sync:** before the secondary leaves Isolated, every packed index owner for that secondary **MUST** have replicas at `applied_lsn == commit_lsn` for those posting records (WALFill/WALPull). **MUST NOT** serve Query on a partial tree.
4. When every item-owner cursor is at end **and** WAL sync is complete, the catalog marks the secondary ready.

Until then, `query()` on that secondary **MUST** return `Isolated` (fail closed). Live Puts during backfill **MUST** write postings as usual (Transact unpublished + Commit, as live); the cursor **MUST** skip already-correct rows.

Group-commit of posting records is auto-tuned under a fixed ceiling. **MUST NOT** the Transact identity ceiling of 100 as a backfill page size. **MUST NOT** an env knob.

`configure` that **drops** a secondary **MUST** stop the cursor and delete postings (bounded). Already-absent postings ⇒ no-op. Six secondaries ⇒ fail closed at configure.

Index status / describe is a read of this catalog+job, not a `CoreCommand` string. **MUST NOT** a projection-type enum.

Item change:

- Payload-only, this secondary’s keys unchanged → that secondary’s WAL unchanged (KEYS_ONLY posting bytes did not change).
- Secondary hash/sort or primary key changes → **delete** old posting (`hash(old_hash_key)`), **insert** new (`hash(new_hash_key)`), plus item unpublished — **one, two, or three** owners, still parallel unpublished then coordinator Commit.
- Delete item → delete every secondary posting.

**MUST NOT** omit the unpublished posting from the index WAL before ACK (Query would miss unless it scatters; that is lazy-fill). **MUST NOT** put a posting only in the item WAL when the index owner is a different partition. Apply into the index tree is after CommitLookup, not a second document persist.

Query `WHERE email = ?` **without** the primary pk **MUST** use a secondary whose hash key path is `email` (or scatter). Nested `WHERE address.city = ?` is the same rule: secondary whose hash key is that path, or scatter + post-filter. The primary sort key is not that lookup.

A secondary hash/sort component **MAY** be a nested path (`address.city`). Put **MUST** extract that node as a scalar `S`/`N`/`B` into that index’s `EngineKey` bytes. Missing path ⇒ no posting (sparse). Wrong kind ⇒ `SystemFailure`. That is the same document encoding, not a flattened table.

## 4. Query, Filter, SQL

Indexed Query / Filter is **`query(QuerySpec)`**: `SortOp` on a **prefix** of that index’s sort-key tuple = tree cursor + optional **`Predicate` post-filter** + optional **project** ([engine.md](./engine.md)). Callers **MUST** supply that one cursor. **MUST NOT** OR on key bounds. `filter` (`Predicate::Or` legal). `SELECT` cols **MUST** lower to `project`. Scan direction **MUST** lower to `forward`. DataFusion **MUST** run only **residual** exprs ([sql.md](./sql.md) §1.1) on the fragment executor. Constraining `sk2` without `sk1` **MUST NOT** be a cursor on this tree. Unindexed nested `WHERE` is still scatter + pushed `Predicate`, not one owner.

**Primary** Query evals `filter` on the item leaf (the document is on this tree).

**Secondary** Query walks the posting tree on a caught-up non-primary of the **index owner**. Then:

- `fetch_item == false` (wrap KEYS_ONLY / `SELECT` only posting keys): serve the posting. `filter` **MUST** be `None` or name only posting components (that index’s hash/sort keys, pk, primary sort keys). Any other path ⇒ `SystemFailure`.
- `fetch_item == true` (`SELECT` a non-key path / `filter` on a non-key path): for each posting, **Get** the item on a caught-up **non-primary of the item owner**, then eval `filter` on that document. Predicate false ⇒ omit the row (not Conflict). Item Get `Isolated` ⇒ Query `Isolated` (fail closed; **MUST NOT** skip the row or return posting bytes as the document). Item `KeyNotFound` after a live posting ⇒ **omit the row** (same as Predicate false). **MUST NOT** Isolated on that `KeyNotFound`. **MUST NOT** serve posting bytes as the document. A later vacuum **MAY** drop the posting; Query **MUST NOT** wait on vacuum. Engine INCLUDE-on-index covering attributes are **not v1**.

Same-owner secondary (hash key = pk): posting and item share that owner; Get is still the catch-up rule on a non-primary of that owner, not a second replica set.

Query with a **non-empty** hash key hits **one** partition (served on a non-primary replica — [write-read.md](./write-read.md) §3). Query with an **empty** hash key scans **this owner’s** tree for **this `table_id`** only (one `(host, core)`). Multi-partition Scan is **Ballista**: one fragment per distinct packed owner ([sql.md](./sql.md) §1.2). **MUST NOT** 16_384 slot fragments.

**Cursor isolation:** per-item as of serve time. `start_after` resumes after the last key. Later pages **MAY** see later Commits. **MUST NOT** a snapshot LSN. **MUST NOT** engine `OFFSET` skip-N. A secondary `fetch_item` Get is a **later** serve of that item: it **MAY** see a Commit that landed after the posting cursor read that key.

SQL is native SkipprDB ([sql.md](./sql.md)). **MUST NOT** a SQL planner as the ACK path. Scatter / shuffle / JOIN **MUST NOT** be advertised as one serialisable snapshot. `pk =` SQL is one partition on a caught-up non-primary replica.

## 5. Who serves

**Catch-up is the read path** ([write-read.md](./write-read.md) §3). Serve Get/`query()` on a **non-primary** Ready host after WALFill/WALPull (`applied_lsn == commit_lsn`). **MUST NOT** pin Query or SQL to the write primary to skip catch-up. Isolated if no non-primary can catch up. Unpublished on this owner: **CommitLookup** before serve ([wal.md](./wal.md) §3.1).

Gossip `CacheFill` only: **Primary Read Version Check** (per object) or do not serve.

Secondary Query is the same catch-up rule on a replica of the **index owner** (item owner when the secondary hash key is `pk`). Per-key version check is **not** the happy path there. `fetch_item` Gets follow [write-read.md](./write-read.md) §3 on the **item** owner.

## 6. Required tests

Normative inventory. Execution: [verify.md](./verify.md).

- Adding a secondary starts backfill without a client opcode; backfill is cursor replay + WAL sync, not Transact; second configure of the same schema does not double-version items
- Crash mid-backfill resumes from the durable cursor; already-matching postings are no-ops
- Query on a secondary still backfilling ⇒ Isolated; after cursor-end **and** WAL sync, Query succeeds
- Live Put during backfill is visible; backfill skip of that posting is a no-op
- INCLUDE covering attributes on a v1 index WAL are unrepresentable (future consideration)
- Key-bound OR / N query() as one Query is unrepresentable
- Key-bound begins_with is SortOp::BeginsWith, not Predicate on an Open pk range
- Secondary Query `fetch_item == false` serves posting; `filter` on a non-key path ⇒ `SystemFailure`
- Secondary Query `fetch_item == true` Gets the item on a non-primary of the item owner after the posting cursor
- Item Get Isolated during `fetch_item` ⇒ Query Isolated (does not skip, does not return posting as document)
- Item `KeyNotFound` during `fetch_item` omits the row (not Isolated, not posting-as-document)
- Payload-only Put does not append a new secondary unpublished when index keys are unchanged
- Wrap ALL / SQL `SELECT *` on a secondary sets `fetch_item`; wrap KEYS_ONLY does not
