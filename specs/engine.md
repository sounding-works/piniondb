# SkipprDB engine contract

Normative. Parent: [skipprdb.md](./skipprdb.md). Layout: [layout.md](./layout.md). Algorithms: [write-read.md](./write-read.md).

SkipprDB **MUST** expose one engine. There is **no** compile-time “ephemeral vs durable” split and **no** runtime enum that mixes ACK barriers. Every **user** mutation is a **Transact** ([§2.2](#22-transact)): unpublished persist (quorum of **N**) on all participants, **coordinator Commit**, then every item-owner publish ([wal.md](./wal.md) §3). Put / Delete / Increment of one key **is** Transact of 1. **`configure` backfill is not Transact** ([indexes.md](./indexes.md) §3.1). **Send completion is NEVER the ACK path.**

Keys are **`EngineKey`**, not opaque `&[u8]`. Values on Put are **`Document`**, not opaque `&[u8]`. Encoding is [layout.md](./layout.md) §1 / §2.1. Every Get / Put / Delete / Increment / Query / Transact item / `restore_table` **MUST** take **`table_id: u16`** (index into `StoreConfig.tables`). Each Transact item carries its own `table_id` (JOIN mutations MAY span tables). Unknown id ⇒ `SystemFailure`. The engine **MUST NOT** take tenant ids or namespace ids as typed parameters. Fronts **MUST** map tenancy onto a unique catalog **name** / `table_id`. `hash_key` is the item pk. **MUST NOT** infer `table_id` from `hash_key`. **MUST NOT** put tenancy in `hash_key` as the isolation mechanism.

```rust
pub struct EngineKey<'a> {
    pub hash_key: &'a [u8],
    pub sort_key: &'a [&'a [u8]], // length 0..=8; empty = no sort key
}

/// Compact `Document` ([layout.md](./layout.md) §2.1). Payload is private.
/// MUST NOT `From<&[u8]>` or a public constructor from unvalidated bytes.
/// Encode from the typed document tree; decode fail-closed (WAL replay, Get copy-out).
pub struct Document<'a> { /* private compact bytes */ }

pub struct WriteAck {
    pub version: u64,
    pub last_op_id: [u8; 16],
    pub attributes: Option<Document<'static>>, // None unless ReturnValues asked and available
}

pub struct IncrementAck {
    pub version: u64,
    pub last_op_id: [u8; 16],
    pub value: i64,
    pub attributes: Option<Document<'static>>,
}

pub enum ReturnValues {
    None,        // default; ACK is version + last_op_id (+ Increment i64)
    AllOld,
    UpdatedOld,  // Patch only
    AllNew,
    UpdatedNew,  // Patch only
}

pub enum ReturnOnCheckFail {
    None,   // default; Conflict has no document
    AllOld, // Conflict carries the stored item
}

pub enum PathOp<'a> {
    Set { path: &'a [u8], value: &'a Document<'a> }, // DocumentPath + Document
    Remove { path: &'a [u8] },
    Increment { path: &'a [u8], delta: i64 },      // i64 N only; same rules as increment()
    SetIfAbsent { path: &'a [u8], value: &'a Document<'a> }, // if_not_exists; still one persist
    ListAppend { path: &'a [u8], value: &'a Document<'a> },  // append to L; missing ⇒ create L
}

pub enum Mutation<'a> {
    Put {
        value: &'a Document<'a>,
        expected: Expected,
        condition: Option<&'a Predicate>,
        return_values: ReturnValues,
        return_on_check_fail: ReturnOnCheckFail,
    },
    Delete {
        expected: Expected,
        condition: Option<&'a Predicate>,
        return_values: ReturnValues,
        return_on_check_fail: ReturnOnCheckFail,
    },
    Patch {
        ops: &'a [PathOp<'a>],
        expected: Expected,
        condition: Option<&'a Predicate>,
        return_values: ReturnValues,
        return_on_check_fail: ReturnOnCheckFail,
    },
}

pub struct TransactItem<'a> {
    pub table_id: u16,
    pub key: EngineKey<'a>,
    pub mutation: Mutation<'a>,
}

pub struct TransactAck {
    pub last_op_id: [u8; 16],
    pub items: Vec<WriteAck>, // one per TransactItem, same order; version after that item’s persist; attributes per that item’s ReturnValues
}

pub trait SkipprEngine: Send + Sync {
    fn get(
        &self,
        table_id: u16,
        key: EngineKey<'_>,
        project: Option<&[&[u8]]>, // DocumentPaths; None = whole document
    ) -> impl Future<Output = Result<SlotView, EngineError>> + Send;

    fn put(
        &self,
        table_id: u16,
        key: EngineKey<'_>,
        value: &Document<'_>,
        expected: Expected,
        condition: Option<&Predicate>,
        return_values: ReturnValues,
        return_on_check_fail: ReturnOnCheckFail,
        op_id: [u8; 16],
        session_id: [u8; 16],
    ) -> impl Future<Output = Result<WriteAck, EngineError>> + Send;

    fn delete(
        &self,
        table_id: u16,
        key: EngineKey<'_>,
        expected: Expected,
        condition: Option<&Predicate>,
        return_values: ReturnValues,
        return_on_check_fail: ReturnOnCheckFail,
        op_id: [u8; 16],
        session_id: [u8; 16],
    ) -> impl Future<Output = Result<WriteAck, EngineError>> + Send;

    fn increment(
        &self,
        table_id: u16,
        key: EngineKey<'_>,
        attr: &[u8], // DocumentPath: empty = root `N`; else nested walk to an `N`
        delta: i64,
        expected: Expected,
        condition: Option<&Predicate>,
        return_values: ReturnValues,
        return_on_check_fail: ReturnOnCheckFail,
        op_id: [u8; 16],
        session_id: [u8; 16],
    ) -> impl Future<Output = Result<IncrementAck, EngineError>> + Send;

    /// One mutation machine. Put / Delete / Increment of one key MUST be Transact of 1
    /// (same unpublished + coordinator Commit). Ceiling 100 item identities.
    fn transact(
        &self,
        items: &[TransactItem<'_>],
        op_id: [u8; 16],
        session_id: [u8; 16],
    ) -> impl Future<Output = Result<TransactAck, EngineError>> + Send;

    /// One-owner index cursor. Empty `hash_key` = scan this partition’s tree for this table.
    /// Multi-partition Scan / SQL scatter is Ballista ([sql.md](./sql.md)).
    fn query(
        &self,
        table_id: u16,
        index: QueryIndex,
        spec: QuerySpec<'_>,
    ) -> impl Stream<Item = Result<SlotView, EngineError>> + Send;

    /// Replay archived committed records for `table_id` through complete `pitr_seq` ([wal.md](./wal.md) §10).
    fn restore_table(
        &self,
        table_id: u16,
        pitr_seq: u64,
    ) -> impl Future<Output = Result<(), EngineError>> + Send;

    fn configure(&self, cfg: StoreConfig) -> Result<(), EngineError>;
}
```

```rust
pub enum QueryIndex {
    Primary,
    Secondary(u8), // 0..=4
}

/// Last constrained sort-key component. Exact left prefix is `QuerySpec.sort_eq_prefix`.
pub enum SortOp<'a> {
    Open,
    Eq(&'a [u8]),
    BeginsWith(&'a [u8]),
    Between { lo: &'a [u8], hi: &'a [u8] },
    Lt(&'a [u8]),
    Le(&'a [u8]),
    Gt(&'a [u8]),
    Ge(&'a [u8]),
}

pub struct QuerySpec<'a> {
    pub key: EngineKey<'a>,              // hash_key empty ⇒ this-partition scan
    pub sort_eq_prefix: &'a [&'a [u8]],  // 0..=7 exact components before `last`
    pub last: SortOp<'a>,
    pub filter: Option<&'a Predicate>,   // path walk / byte-range skip on stored bytes; false ⇒ skip row
    pub project: Option<&'a [&'a [u8]]>, // DocumentPaths; None = whole document (SELECT *)
    pub forward: bool,                   // true = ScanIndexForward / ORDER BY ASC; false = DESC
    pub start_after: Option<EngineKey<'a>>, // exclusive resume; None = from the start of the bound
    pub limit: u32, // matching rows this call; 1..=100 (TRANSACT_ITEM_CEILING)
    pub fetch_item: bool, // secondary: false = KEYS_ONLY posting; true = Get item after cursor
}
```

The API is **object** get / put / delete / increment / **transact** plus **one-owner Query** plus **`restore_table`**, all keyed by **`table_id`**. SQL is native SkipprDB via DataFusion + Ballista ([sql.md](./sql.md)) — **not** a method on this trait (no SQL string here). **MUST NOT** verify JWTs. **MUST NOT** a public Flight SQL listener. **MUST NOT** expose `get_chunk`, `put_chunk`, opaque `&[u8]` keys, `put(&[u8])`, or WAL key fragments to callers. `sort_key.len() > 8` ⇒ `SystemFailure` before DMA. `sort_eq_prefix` that skips a left component (`sk2` without `sk1`) ⇒ `SystemFailure`. `QueryIndex::Secondary(n)` with `n > 4` or a missing secondary ⇒ `SystemFailure`. `table_id as usize >= cfg.tables.len()` ⇒ `SystemFailure`. `pitr_seq == 0` ⇒ `SystemFailure`. The planner **MUST** lower SQL `WHERE` into `QuerySpec` ([sql.md](./sql.md) §1.1), SQL `SELECT` columns into `QuerySpec.project` ([§ Projection](#projection)), and SQL mutations into `query()` pages then `transact` ([sql.md](./sql.md) §1.3). `used > 1_048_576` ⇒ `CeilingExceeded { ceiling: 1_048_576 }`. `limit == 0` or `limit > 100` ⇒ `SystemFailure`. `items.len() == 0` ⇒ `SystemFailure`. `items.len() > 100` ⇒ `CeilingExceeded { ceiling: 100 }`. Duplicate `(table_id, EngineKey)` in one Transact ⇒ `SystemFailure`.

**Query isolation:** each streamed row is linearizable **as of that replica’s `applied_lsn` when the row is served** ([write-read.md](./write-read.md) §3). One `query()` call **MUST** stop after `limit` matching rows (`filter` survivors). `start_after` continues from the last encoded `EngineKey` (compile-layer resume / SQL key resume). `forward == false` walks the same bound descending. A later page **MAY** observe Commits that landed after page 1. **MUST NOT** a Query snapshot `commit_lsn` / `applied_lsn` freeze. **MUST NOT** `REPEATABLE READ` / table-snapshot isolation on `query()`. **MUST NOT** pin the write primary to freeze a view. **MUST NOT** engine `OFFSET` skip-N (resume is `start_after` only). **MUST NOT** an unbounded stream from one `query()` call. Scatter/JOIN **MUST NOT** be advertised as one linearizable snapshot. Point `WHERE pk = ?` remains per-key linearizable once that replica is caught up. Secondary `fetch_item` is a Get of the item after the posting cursor ([indexes.md](./indexes.md) §4); `fetch_item == false` on Primary is ignored.

SQL `SELECT` without `LIMIT`, SQL mutations without a user transaction, and SkipprDB Query/Scan **MUST** walk by repeating this same page (`limit` + `start_after`) until a page is empty ([sql.md](./sql.md) §1.3). That loop is the SkipprDB planner, **off** the owner CAS loop.

### QuerySpec key bounds

Callers pass **one** `QuerySpec` into `query()`. **MUST NOT** a query-language string on `query()`.

```text
pk equality            → QuerySpec.key.hash_key
left-exact SK prefix   → sort_eq_prefix
last SK constraint     → SortOp  Eq | BeginsWith | Between | Lt | Le | Gt | Ge
no SK constraint       → SortOp::Open
forward                → forward
start_after            → start_after
limit                  → limit (1..=100)
```

PK **MUST** be equality. Missing hash-key equality ⇒ fail closed. `begins_with` / `between` / comparisons on the last constrained sort component **MUST** be `SortOp` (tree seek). **MUST NOT** `SortOp::Open` plus `Predicate` on the sort key as the happy key-bound path.

**No OR on key bounds.** `QuerySpec` is one `hash_key` + one `SortOp` cursor. There is no union cursor and no disjunctive `SortOp`. Composite `sort_key` is a **left prefix AND**, not OR of hash keys. `transact` is **mutations** of N identities. N `get`s are **point** reads of known full keys, not SK ranges. `Predicate::Or` is filter / write condition / SQL post-filter after a single seek — not a second key-bound machine.

`pk = A OR pk = B` (or two SK ranges) as N `query()` calls **MUST NOT** be one QuerySpec: that is N cursors and a second pagination token. Callers that know full identities use Get / batched Get / TransactGet. Callers that need document OR use `Predicate::Or` on **one** key-bound seek (or Scan). SQL `WHERE pk = a OR pk = b` is the SQL planner (two Gets or scatter).

### Query filter

Callers set `QuerySpec.filter` (same `Predicate` AST as writes). `Predicate::Or` is legal. Eval is a **path walk** on stored compact bytes ([layout.md](./layout.md) §2.1 byte-range skip), then [Projection](#projection). **MUST NOT** deserialize the whole item into a heap tree to eval named paths. **MUST NOT** filter after a full prefix stream when `SortOp` can express the conjunct. Scan is `hash_key` empty + this filter, one fragment per owner ([sql.md](./sql.md) §1.2).

### Projection

`SELECT col…` **MUST** push to `get(…, project)` / `QuerySpec.project`: a list of DocumentPaths. `None` / empty = whole document (`SELECT *`). Filter / Predicate **MUST** run on **stored** path values **before** project copy-out (byte-range skip of unused siblings). Copy-out **MUST** be a compact `Document` of those paths only (missing path omitted). **MUST NOT** ship the full item to the caller and drop keys after copy-out. **MUST NOT** decode unused attributes to serve a subset. Secondary `fetch_item == false`: `project` **MUST** name only posting key paths, else `SystemFailure` (same as `filter`). `fetch_item == true`: Get item, then project.

### Batched get / write

Ceiling **100** identities (same as Transact / `query()` page). **MUST NOT** a second engine opcode.

- **Batched get** = N `get`s, **not** a snapshot. Isolated keys return as unprocessed; others succeed.
- **Independent batched write** = N `put` / `delete` (not atomic). Isolated keys unprocessed.
- **Atomic batch** = `transact()` of those items (existing machine). Over 100 ⇒ `CeilingExceeded { ceiling: 100 }`.

### Scan

Empty `hash_key`, `SortOp::Open` (or a bound), `forward`, `limit`, `start_after`, optional `filter` / `project`. Multi-owner Scan is Ballista one fragment per packed owner. Resume token is `(owner, EngineKey)`. Parallel segment scan **MUST NOT** exist. PartiQL **MUST NOT** exist. SkipprDB SQL is DataFusion ([sql.md](./sql.md)).

Queue opcodes and product JSON wires are **not** methods on `SkipprEngine`.

## 1. One engine

The trait above is the KV API (Get/Put/Delete/Increment/Transact/Query) plus `restore_table` ([wal.md](./wal.md) §10). SQL is native SkipprDB but not a method here ([sql.md](./sql.md)). One ACK barrier for every mutation: Transact. Restore is not a user Put ACK.

## 2. `Expected`

```rust
pub enum Expected {
    Blind,
    MustNotExist,
    Version(u64),
}
```

Client-visible **object version** is a per-object monotonic `u64` published by the partition primary. It increments by exactly 1 on each successful publish (including tombstones). **MUST** persist that `u64` in the version line so recovery cannot mint a lower version.

WAL LSN **MAY** be stored for operations telemetry. It **MUST NOT** be the optimistic-concurrency token. LSNs skip across group commit; `expected + 1` would be unimplementable if they were the OCC token.

| `expected` | Condition | On success |
|------------|-----------|------------|
| `Blind` | None | Publish `v_published + 1`, or **1** if absent / vacuumed / **expired**. Expired **MUST NOT** become `N + 1`. |
| `MustNotExist` | No **live** record (EMPTY, tombstone, expired, or vacuumed) | Same as Blind. If a **live** (not expired) record exists ⇒ `Conflict`. |
| `Version(v)` | Live **or tombstone** with `version == v` (not expired) | Publish `v + 1`. If the version cell is **absent** (vacuumed / never existed) **or the live record is expired** ⇒ `KeyNotFound`. **MUST NOT** create. **MUST NOT** continue an expired generation. If a live/tombstone record exists with a different version ⇒ `Conflict`. |

**MUST NOT** last-write-wins by wall clock. **Clients are not required to send a version.** `Expected::Blind` is the default write: the owner reads the current object (cache or WAL/pages), sets `v_base` itself, and the version compare uses **that** `v_base`. `Expected::Version(v)` is optional OCC for callers who already did a Get. `op_id` plus **session** is retry identity, not a substitute version.

## 2.1 `Predicate`

Closed document AST. **Writes** and **Query/SQL post-filter** share this type and the DocumentPath walk ([layout.md](./layout.md) §2.1). `None` / empty ⇒ true.

**Write:** evaluated on the **stored** item in the same unpublished persist as `Expected` ([§2](#2-expected)). Both MUST pass or the owner MUST NOT persist. False ⇒ `Conflict`.

**Query / SQL:** evaluated on each **candidate** document the tree cursor yields. False ⇒ **skip the row** (not `Conflict`). **MUST NOT** stream a row that fails `filter` to DataFusion as the happy path when that conjunct lowered into `Predicate`.

SQL `WHERE` conjuncts that this AST can express **MUST** lower the same way ([sql.md](./sql.md) §1.1). **MUST NOT** a query-language or SQL string on this type or on `CoreCommand`. **MUST NOT** Get-then-Put as the atomic write condition. **MUST NOT** Filter after a full prefix stream as the Query happy path when `SortOp` applies.

The engine **MUST NOT** a name map, a value map, or leftover `#` / `:` aliases. SQL bind parameters stay in the SQL planner. Native `SkipprEngine` callers already pass resolved paths and compact literals.

```rust
pub enum Cmp {
    Eq, Ne, Lt, Le, Gt, Ge,
}

pub enum Predicate {
    And(Vec<Predicate>),
    Or(Vec<Predicate>),
    Not(Box<Predicate>),
    Cmp { op: Cmp, path: Vec<u8>, literal: Vec<u8> }, // DocumentPath + compact Document node
    Between { path: Vec<u8>, lo: Vec<u8>, hi: Vec<u8> },
    In { path: Vec<u8>, literals: Vec<Vec<u8>> },
    Exists { path: Vec<u8> },
    NotExists { path: Vec<u8> },
    BeginsWith { path: Vec<u8>, prefix: Vec<u8> }, // stored node is S or B
    Contains { path: Vec<u8>, needle: Vec<u8> },   // stored S (substring) or SS/NS/BS (membership)
    AttributeType { path: Vec<u8>, kind: u8 },
    Size { path: Vec<u8>, op: Cmp, n: u32 },       // S/B bytes; L/SS/NS/BS member count; M keys
}
```

**MUST NOT** a query-language string, SQL string, JSON pointer, or name/value alias maps on this type or on `CoreCommand`. **MUST NOT** Get-then-Put as the atomic condition path.

Ceilings (fail closed ⇒ `SystemFailure`): tree **≤32** nodes; `And`/`Or` fan-out **≤8**; `In` **≤32** literals; DocumentPath rules in [layout.md](./layout.md) §2.1; encoded predicate **MUST** fit the unpublished DMA image ([layout.md](./layout.md) unpublished trailer). Unknown tag ⇒ `SystemFailure`.

Eval walks the compact document (same path walk as Filter / SQL / Increment). EMPTY, tombstone, and expired ⇒ empty document (`Exists` false, `NotExists` true). Missing path or type mismatch on `Cmp` / `Between` / `BeginsWith` / `Contains` / `Size` ⇒ **false**, not `SystemFailure`. `Contains` needle kind **MUST** match the stored node (`S` needle on `S`/`SS`, `N` on `NS`, `B` on `BS`); else false. **MUST NOT** a DocumentPath step that indexes `SS`/`NS`/`BS` (`tags[0]` is SQL residual, not this AST). Write false ⇒ `Conflict`, **MUST NOT** persist, **MUST NOT** a second persist round. Query false ⇒ omit from the stream.

`Expected` and `Predicate` are AND. Version match + predicate false ⇒ `Conflict`, no WAL Commit. Predicate true + `Expected::Version` mismatch ⇒ `Conflict`. Wrap **MAY** also set `Expected` (e.g. `MustNotExist`) when the expression is an existence check; that is still one persist.

Fronts **MAY** map engine `Conflict` to a product conditional-failed error (Item = `attributes` when present). **MUST NOT** a second engine error variant for predicate false.

## 2.2 Transact

Put, Delete, `increment()`, and SQL / wrap multi-item writes **MUST** use this machine ([wal.md](./wal.md) §3). **MUST NOT** a second 2PC. **MUST NOT** a per-row Commit loop **on the owner ACK path**. Windowed `query()` + `transact()` ([sql.md](./sql.md) §1.3) is the planner, not a second persist machine.

```text
participants = item owners of items[] 
             + those items’ different-owner secondaries
             + session owner if session_id ≠ 0
coordinator  = item owner with lowest SlotIndex
unpublished  all participants in parallel (majority of N each)
if any Expected / Predicate false: no Commit, Conflict (attributes per ReturnOnCheckFail)
Commit on coordinator WAL only
every item owner publishes (ACK waits here)
index / session apply after CommitLookup (ACK does not wait)
```

`put` / `delete` / `increment` **MUST** be Transact of one item (same `op_id` / session / unpublished / Commit). `increment` is `Patch` of one `PathOp::Increment`.

**Ceilings:** `items.len()` in `1..=100`; `items.len() > 100` ⇒ `CeilingExceeded { ceiling: 100 }` (not `SystemFailure`). Duplicate `(table_id, encoded EngineKey)` ⇒ `SystemFailure`. `Patch.ops` non-empty and **≤32** PathOps. DocumentPath and Predicate ceilings otherwise unchanged. **MUST NOT** an env knob. Mutation **kind** is still Put / Delete / Patch of closed PathOps — **MUST NOT** DataFusion eval on the persist. The caller / SQL **MUST** map `CeilingExceeded` to a message that the transaction ceiling was reached and the caller **MUST** supply `LIMIT 100` (`LIMIT` = that ceiling). **MUST NOT** a silent prefix Transact of 100 then a vague `SystemFailure`.

**PathOp (owner loop, same unpublished persist as `Expected` / `Predicate`):**

- `Set`: write `value` (`Document`) at `path`. Missing `M` ancestors **MUST** be created. Wrong-shape ancestor (`S` where `M` is required) ⇒ `SystemFailure`. Empty path = replace the root (same as Put of that document).
- `Remove`: drop the node at `path` if present; missing path is success (no-op). **MUST NOT** Delete the item. Empty document after remove still exists.
- `Increment`: same i64 rules as [§ Increment](#increment). Stored `f64` / decimal ⇒ `SystemFailure`.
- `SetIfAbsent`: if `path` is missing, same as `Set`; if present, leave it (Update still succeeds). **MUST NOT** whole-item `Conflict`.
- `ListAppend`: append `value` to list at `path`; missing path **MUST** create `L` of one; stored non-`L` ⇒ `SystemFailure`.
- Several PathOps on one item apply **in list order** on the stored document. Unpublished WAL is that PathOp **command**, **not** the after-image ([wal.md](./wal.md) §4). Publish is the after-image in DMA (apply, then directory). Empty-path `Set` = Put of that document (full image on WAL).

**MUST NOT** Get-then-Put to emulate `Set` / `SetIfAbsent` / `ListAppend`. **MUST NOT** Get+Put ADD to emulate `Increment`.

## 2.3 ReturnValues

`ReturnValues` / `ReturnOnCheckFail`. Default **`None`**: ACK is `version` + `last_op_id` (and Increment `i64`). **MUST NOT** copy a document onto that ACK unless asked. This is the small-payload default for every caller, not a consumer-specific subset.

Computed on the **same** unpublished persist as `Expected` / `Predicate` / PathOp. **MUST NOT** wrap Get-then-Put or Get-after-ACK as the ReturnValues path (races).

| Variant | Image | Legal on |
|---------|--------|----------|
| `None` | no `attributes` | Put, Delete, Patch |
| `AllOld` | stored document before this apply (absent / tombstone / expired ⇒ `attributes: None`) | Put, Delete, Patch |
| `AllNew` | published document after this apply | Put, Patch. Delete ⇒ `SystemFailure` |
| `UpdatedOld` | compact `M` skeleton of PathOp paths as stored **before** apply | Patch only. Put/Delete ⇒ `SystemFailure` |
| `UpdatedNew` | same skeleton **after** apply | Patch only. Put/Delete ⇒ `SystemFailure` |

`Updated*` walks each `PathOp` path from the root (nested partial). `Remove`: include the node in Old if it existed; omit it from New. `Set` / `Increment`: New is the written node. Missing Old path ⇒ omit that path. **MUST NOT** ship `AllNew` and let the caller drop keys as the happy `Updated*` path.

`increment()` is Patch of one Increment PathOp, so all five variants are legal. `IncrementAck.value` is always the post-increment `i64` (8 bytes). `attributes` still follows `ReturnValues`.

`ReturnOnCheckFail::AllOld`: `Predicate` / `Expected` false ⇒ `Conflict { attributes: Some(stored) }` when a stored live item exists, else `Conflict { attributes: None }`. **MUST NOT** persist. `None` (default) ⇒ `Conflict { attributes: None }`.

**Duplicate `op_id` (no second apply):** `AllNew` / `UpdatedNew` **MAY** copy-out from the published item **iff** `published.last_op_id == op_id`. `AllOld` / `UpdatedOld` are **not** reconstructed (old image was overwritten) ⇒ `attributes: None` on that success ACK. Session-ring hit after another writer moved `last_op_id`: same rule; **MUST NOT** invent Old from the current item. **MUST NOT** store ReturnValues blobs on the session row (keeps the default path small).

SQL `RETURNING *` / `RETURNING col…` compiles to `AllNew` (INSERT/UPDATE) or `AllOld` (DELETE); column lists are SQL projection of that `Document` (not a sixth engine variant). SQL without `RETURNING` **MUST** pass `None`. The **engine** still accepts any legal row in the table above.

**MUST NOT** a CoreCommand string. Enum on `Mutation` / unpublished flags ([datapath.md](./datapath.md)).

## 3. `op_id`, session, and `last_op_id`

Put, Delete, Increment, and Transact **MUST** take `op_id` and `session_id`. The published record **MUST** store `op_id` as `last_op_id` (who last won **this key**). A successful ACK **MUST** return that `last_op_id`. Get **MUST** expose `last_op_id` from the header (`SlotView`). One Transact is one `op_id` (session ring is one op).

Durable retry across **many SDK instances** is the **session ring** on the session-owner WAL ([layout.md](./layout.md) §7), not `last_op_id` alone. `last_op_id` on the object is a fast path when it still matches; after another client writes the key it will not.

The proxy **MUST** DMA `session_id` into the unpublished header (`unpublished_session`). The 64-byte `CoreCommand` does not grow. The owner **MUST** zero that field on publish.

The owner **MUST** cache session rows in RAM as a **positive cache** ([layout.md](./layout.md) §7): duplicate hit ⇒ ACK without WAL; RAM miss ⇒ read durable session on the session owner, never “treat as new.” New applies still persist session **unpublished** on the session owner; apply into the ring is after coordinator CommitLookup ([wal.md](./wal.md) §3.1). RAM on an item owner is a positive cache of **committed** session ops only.

**Engine MUST:**

```text
if (op_id == 0) != (session_id == 0): SystemFailure   # both zero = dumb client; else both set
if op_id == 0 and session_id == 0:
    # at-least-once; skip 0x02
    goto Expected / apply

# in-flight join (same key, same op_id) unchanged

if op_id != 0 and published.last_op_id == op_id and body matches:
    return ACK   # object fast path; MUST NOT a second apply

if op_id != 0 and ram_session hit and ring has op_id:   # filled this incarnation from durable
    if body matches: return ACK   # MUST NOT WAL; MUST NOT decide expire here
    else: SystemFailure
# RAM miss MUST NOT mean new op

# same all-or-nothing persist set as the object compare (new apply, or RAM miss replay):
sess = Get session row on session owner
# fill ram_session from sess
if sess present and sess.expire_at >= session_owner_now:
    if some entry.op_id == op_id:
        if body/kind/crc match: return ACK from the entry (same version / Increment value)
        else: SystemFailure
else:
    treat as empty ring   # TTL elapsed; retry MAY apply again

# Expected / apply as today
# on success, same persist set: object + same-owner secondaries; other index owners; session ring
# expire_at = session_owner_now + 24h
```

Same `op_id` still in-flight (persist not published, including **persist unknown**) **MUST** join that waiter, not start a second apply. Persist unknown: read the session row (and object if needed); match ⇒ publish+ACK; else abort+`Isolated`.

**Client / SDK MUST:**

1. Create a random 16-byte `session_id` per process (or reconnect) and persist it for the session lifetime.
2. Generate a fresh `op_id` for each **new** logical operation.
3. On timeout / `Isolated` / reconnect, **retry with the same `session_id` and `op_id`**.
4. **MUST NOT** reuse a previous ACK’s `last_op_id` as a **different** write’s `op_id`.
5. Persist both ids until ACK if the application needs crash-safe retries. Forgotten ids ⇒ new write.
6. Expect replay only among the **last 32** ops on that session **and** only while the 24-hour sliding TTL has not elapsed.

Zero `op_id` and zero `session_id` together: dumb client, at-least-once. Official SDKs **MUST** send both non-zero.

`Expected` and session/`op_id` are different jobs: `Expected` is OCC against **version**. `Predicate` is the document condition. Session ring is “this request already committed.” Check the ring (and last_op_id fast path) **before** `MustNotExist` / `Version` / `Predicate`.

### Increment

Store `N` remains a **tagged tower** (`i64` | `f64` | tagged decimal) for Put/Get/Filter/SQL compare ([layout.md](./layout.md) §2.1). **Increment is `i64` only.**

- Target path ([layout.md](./layout.md) §2.1): empty `attr` ⇒ root; else walk `M` keys and `L` indexes. Missing key **or expired**: create at version `1` with an `i64` `N` = `delta`. Predicate still runs on the empty/expired document. **MUST NOT** increment the expired `N`.
- Stored node **MUST** be tag `i64` (or absent, which creates `i64`). Stored `f64` or tagged decimal ⇒ `SystemFailure`. **MUST NOT** coerce, round, or decimal-ADD. Wrong shape (`S`/`M`/`L`/…) or a missing step on an existing document ⇒ `SystemFailure`.
- Arithmetic is two’s-complement `i64` (wraps; **MUST NOT** error on overflow). **MUST NOT** a decimal library in the owner loop.
- `expected` and `condition` are the same persist as Put ([§2.1](#21-predicate)). Predicate false ⇒ `Conflict`, no bump.
- Duplicate non-zero `op_id` follows §3 (session ring / last_op_id fast path; return current `i64`, no bump).
- SQL `UPDATE n = n + 1` **MUST** call Increment **only** when the stored (or created) node is `i64`. Non-`i64` `N` ⇒ fail closed or `SystemFailure` here — **MUST NOT** Get+Put ADD as the atomic path.
- SQL `UPDATE … SET status = ?` **MUST** be `PathOp::Set`, not Get+Put of the whole document.

## 4. `EngineError`

```rust
pub enum EngineError {
    Conflict { attributes: Option<Document<'static>> },
    LeaseExpired,   // optional Primary Read Lease ended; retry Get
    KeyNotFound,
    RetryLimited,
    Isolated,
    CeilingExceeded { ceiling: u32 }, // identities: 100; used-bytes: 1_048_576 — callers MUST read `ceiling`
    SystemFailure,
}
```

**MUST NOT** add a `Stale` success path. **MUST NOT** map `Isolated` to a cached value. **MUST NOT** map a Transact over the identity ceiling to `SystemFailure`. `CeilingExceeded.ceiling` is **100** (identities / `query()` page) **or** **1_048_576** (item used bytes). Callers **MUST** read the field. **MUST NOT** one constant for both.

## 5. `SlotView`

```rust
pub struct SlotView {
    pin: PinGuard,          // holds pin_count until drop
    slots: SlotSpan,        // size-class slot or page run
    logical_len: u32,       // unpadded record bytes (header + key + value)
    version: u64,           // from header
    last_op_id: [u8; 16],   // from header
}
```

- **MUST NOT** use `bytes::Bytes` (or any Arc-backed shared buffer) inside the engine.
- Copy-out **MUST** happen at the protocol/front edge.
- **MUST NOT** hold a `SlotView` across `await` without the pin remaining alive.
- A worker thread **MUST NOT** retain a raw slot pointer after unpin.
- `logical_len` **MUST NOT** include size-class padding. Padding still occupies RAM and **MUST** be metered ([metering.md](./metering.md)).

`PinGuard` and `SlotSpan` are implementation types. The contract is: a pin keeps the slot from returning to the free list until drop; the span names which slot or page run holds the bytes. **MUST NOT** copy the payload to serve a Get when a pin is held (zero-copy until the edge).

## 6. Write and cache behaviour

1. **Put / Delete:** the proxy/NIC has already DMA-filled **one** unpublished size-class slot or **one contiguous page run** in the owner’s arena ([datapath.md](./datapath.md), [layout.md](./layout.md) §3.1). The owner **MUST** transfer that image (stamp version / `last_op_id` / CRC). **MUST NOT** a second alloc or payload memcpy to publish. **MUST NOT** a linked list of non-adjacent pages. **Patch:** unpublished DMA is the PathOp command (+ optional Predicate trailer), not the after-image. The owner **MUST** apply PathOps onto the stored document, then publish the after-image (in-place if it still fits the slot/run; new contiguous slot/run if it grew). WAL is the PathOps ([wal.md](./wal.md) §4).
2. Unpublished + Commit ([wal.md](./wal.md) §3): the owner compares the object version line (`version` + `expire_at`) **and** (if `op_id != 0`) the session row on the **session owner** **and** `Predicate` on the stored document ([§2.1](#21-predicate)). If the stored object is **expired** on the primary clock: `Expected::Version` ⇒ `KeyNotFound`; Blind/MustNotExist/Increment **Clear** the object and write version **1** (**MUST NOT** `N + 1`). Otherwise append unpublished command records only if `stored.version == v_base` (absent + `v_base == 0` for create; absent + `v_base > 0` ⇒ `KeyNotFound`), same-owner secondary postings on the item WAL, different-owner secondary WALs in parallel, session ring (append, drop oldest past 32, sliding 24h `expire_at`). Majority of **N** per participating owner. Then the **coordinator** persists **Commit** `{op_id, commit_lsn}`. That Commit is the atomic boundary. **MUST NOT** persist with no version read. **MUST NOT** persist when `Predicate` is false. **MUST NOT** a second persist round for the compare, predicate, same-owner trees, or the session row. **MUST NOT** a memory-only commit marker. Session-row abort from another in-flight op of the **same** session **MUST** retry this persist (bounded), not surface as object `Conflict`. The cluster-view record uses the same Get/persist pattern on `G` ([cluster.md](./cluster.md)).
3. On Commit success: atomic metadata publish (directory CAS), then ACK `WriteAck` / `IncrementAck` (`version` + `last_op_id`; `attributes` only if `ReturnValues` ≠ `None`).
4. On unpublished abort or missing Commit: free unpublished storage, do not publish, return `SystemFailure` or `Conflict` as appropriate.
5. New primary **MUST** replay WAL / load checkpoint for a key before the first write to that key.
6. RAM cache: HugePages free lists (no malloc). Watermarks + bounded CLOCK/sample on the owner loop ([layout.md](./layout.md) §8). **MUST NOT** a linked-list LRU or a per-Put full purge. **MUST NOT** evict WAL/pages. **MUST NOT** evict unpublished/pinned slots. Get-miss fills: id-only **probation** (4096); admit to the main directory only on a **second** fetch and only if hotter than the victim. Put keeps its DMA slot.
7. Cache miss: **one** coalesced fetch per `(node, key)` from another node, WAL/pages, or owner. Waiters share the result. First fetch on this node **MUST NOT** take a main-directory LIVE slot. Probation **MUST NOT** skip Primary Read Version Check.
8. **MUST NOT** ACK on cache fill, replica blit, send completion, CacheFillAck, WALFill send, B-tree page persist, or local send completion. ACK waits on remote persist.

After publish, the primary **MAY** gossip `CacheFill` to other cache-placement hosts (v1 targets two other hosts). That copy is **optimistic**. Local send completion **MUST NOT** ACK the client. There is **no** CacheFillAck and **no** ApplyACK.

## 7. `configure` (off the CAS loop)

```rust
pub struct IndexSchema {
    pub hash_key: Vec<u8>,           // DocumentPath into the item (scalar S/N/B)
    pub sort_key: Vec<Vec<u8>>,      // 0..=8 DocumentPaths
}

pub struct TableSchema {
    pub name: Vec<u8>,
    pub primary: IndexSchema,
    pub secondaries: Vec<IndexSchema>, // ≤5
}

pub struct StoreConfig {
    pub cache_quota_bytes: u64,
    pub tables: Vec<TableSchema>,
}
```

- **MUST NOT** run on the owner CAS/publish path. **MUST NOT** be a `CoreCommand`.
- Cache quota is a **store** budget, not a tenant quota. Product wraps enforce tenant caps **outside** SkipprDB.
- `tables` is the SQL/`query` catalog ([sql.md](./sql.md)). `table_id` is the index into this vec. Six secondaries ⇒ fail closed. `sort_key.len() > 8` ⇒ fail closed. Duplicate `name` ⇒ fail closed. Each `hash_key` / `sort_key` entry is a DocumentPath ([layout.md](./layout.md) §2.1); nested paths are allowed. Put takes **`table_id` + `EngineKey`**. Fronts **MUST** pass `table_id` for a catalog row whose **name** is unique (a wrap MAY compose tenancy into that name). `hash_key` is the item pk. The engine **MUST NOT** a tenant type. The engine **MUST** extract secondary posting keys from those paths in the document. **MUST NOT** infer table from `hash_key`.
- **MUST NOT** `ttl_default_ms` or `ttl_cap_ms`. Wraps stamp `expire_at` or leave `0`; the engine does not invent or shorten lifetime.
- Restart: cache cold; config **MUST** be rehydrated by the caller.
- Adding a secondary **MUST** start [indexes.md](./indexes.md) §3.1 backfill (cursor + WAL sync). **MUST NOT** Transact.

## 8. Dumb clients

Proxies and fronts **MUST NOT** expose a weaker contract than this trait. **MUST NOT** add a consistency flag that SkipprDB does not honor.

## 9. Required unit tests (failing first)

Normative inventory for this chapter. Execution: [verify.md](./verify.md) (simulator runs **this** owner code; fuzz feeds that checker). An implementation **MUST** include tests for:

- OCC mismatch ⇒ `Conflict`
- Write `Predicate` false ⇒ `Conflict { attributes: None }` by default; `ReturnOnCheckFail::AllOld` carries stored item; no unpublished persist / no Commit
- Default `ReturnValues::None` ⇒ `WriteAck.attributes` is `None`
- Put `AllOld` of an existing item ⇒ attributes = pre-image; missing key ⇒ attributes `None`
- Patch `UpdatedNew` of `Set` one path ⇒ attributes is that nested skeleton, not the whole item
- Put `UpdatedNew` / Delete `AllNew` ⇒ `SystemFailure`
- Wrap Get-after-ACK is not the ReturnValues path
- Duplicate `op_id` + `AllNew` while `last_op_id` still matches ⇒ attributes from published; `AllOld` on that duplicate ⇒ attributes `None`
- `Expected::Version` match + `Predicate` false ⇒ `Conflict`, no persist
- `Predicate` true + `Expected::Version` mismatch ⇒ `Conflict`, no persist
- Absent / tombstone / expired: `Exists` false, `NotExists` true
- Query-language string on `CoreCommand` or `Predicate` is unrepresentable
- Alias / placeholder maps on `SkipprEngine` / `Predicate` / `QuerySpec` are unrepresentable
- Leftover alias tokens (`#` / `:`) in DocumentPath or compact literal is unrepresentable
- Wrap-only Get-then-Put is not the atomic write-condition path
- Duplicate Put `op_id` after crash (RAM empty, WAL has the record) ⇒ same `WriteAck`, one apply
- Duplicate retry while owner RAM still has the session ring ⇒ ACK with no WAL
- RAM session miss after the session owner committed the same session op ⇒ durable session read, ACK, no second apply
- RAM session miss **MUST NOT** apply as new without a durable session read
- RAM session ACK after restart without a durable session read is unrepresentable
- Session TTL expire uses the session-owner clock, not the item-owner clock
- Isolated session owner: new persist Isolated; RAM duplicate of a row filled this incarnation still ACK
- Duplicate MustNotExist `op_id` after successful create ⇒ `WriteAck`, not `Conflict`
- Same `op_id`, different Put body ⇒ `SystemFailure`
- Client B writes the same key after client A; A retries `session_A`/`op_A` ⇒ `WriteAck`, A’s value not re-applied on top of B
- Session row expired (injected clock + 24h) ⇒ retry MAY apply again
- 33rd distinct op on a session, then retry of the first ⇒ second apply (fell off the ring of 32)
- Zero `op_id` with non-zero `session_id` (or the reverse) ⇒ `SystemFailure`
- Zero `op_id` Blind retried after crash ⇒ second apply (client did not identify the operation)
- New write **MUST NOT** reuse the previous ACK `last_op_id` as its `op_id` (would no-op) — SDK test
- Increment duplicate `op_id` ⇒ no bump
- Delete / TTL tombstone Get ⇒ `KeyNotFound`
- Directory full: evict published unpinned or `SystemFailure`; probe never EMPTY in the middle of a chain
- Evict a LIVE in the middle of a probe chain: later key still hits (backshift); no `DIR_TOMBSTONE`
- Directory `max_keys` is `next_pow2(2 * quota / 128)`; no 32-step insert cap
- Lookup examines tags 8-wide (cache line); still linear probe until EMPTY
- First Get-miss fill is not inserted LIVE; `object_id` lands in 4096-entry id-only probation; payload is not stored there
- Second fetch of a probation id may admit to the main directory only if hotter than CLOCK victim
- Probation hit does not skip Primary Read Version Check; probation evict does not `Clear` WAL
- Watermark eviction is a bounded owner-loop batch; Put does not malloc or scan the whole directory
- Directory full ⇒ fail closed
- Arena full ⇒ fail closed
- Arena uses anonymous `mmap` when HugePages are absent; `malloc` per Put is unrepresentable
- Successful ACK with **N=1** is unrepresentable
- A RAM ACK / compile-time persist fork is unrepresentable
- Pin across a fake `await` (use-after-free forbidden)
- Replica cache apply of `v6` after `v7` rejected
- Two overlapping WAL persists at the same `v_base`: one commit, one abort; no silent last-write-wins
- Stale owner persist after a new owner already published `v_base+1` ⇒ abort, no clobber
- Vacuum then `Expected::Version(old)` ⇒ `KeyNotFound`, object not resurrected
- Vacuum then Blind / MustNotExist ⇒ new object at version 1
- `persist_unknown_result`: replica-set log has Commit ⇒ redo publish+ACK; else abandon unpublished + `Isolated`; no second persist until resolved
- Client ACK does not occur on blit, send completion, WALFill, B-tree page persist, or kernel TCP
- `ConsistentRead` does not exist in the engine API
- Two distinct keys with the same `object_id` ⇒ `SystemFailure` on the second insert; no metadata chain
- Compile-time `cluster_key` / rotate-cluster_key opcode unrepresentable
- Empty-create stamps `cluster_key` into cluster-view WAL iff absent; second persist does not mint
- JOIN / reboot loads `cluster_key` from WAL; env / wrap is not authority
- Digest mismatch ⇒ SystemFailure (does not remap)
- Bad cluster `header_crc32c` or `payload_crc32c` ⇒ frame dropped, not applied
- Bad `record_crc32c` on WAL replay, page load, or CacheFill ⇒ `SystemFailure`, not served
- Replica wall clock in the future **MUST NOT** make Get return `KeyNotFound` if the primary still says live
- Primary says expired ⇒ Get `KeyNotFound` on every node; no free on that path
- Blind Put of expired live record **MUST NOT** publish `N + 1`; Clear + version 1 or KeyNotFound
- `Expected::Version(N)` on expired ⇒ `KeyNotFound`
- Delete of expired ⇒ `KeyNotFound`, no tombstone `N + 1`
- Increment of expired ⇒ new object version 1 with `delta`, not bump of the dead `i64`
- TTL sweeper vacuums expired LIVE (Clear), does not tombstone at `N + 1`
- No `ttl_default_ms` or `ttl_cap_ms`; `expire_at = 0` is immortal; a far-future non-zero `expire_at` is stored as given
- Engine does not use a document field as the TTL clock (`expire_at` is the header)
- Document value is `Document` (typed kinds in compact binary); `put(&[u8])` / `Mutation::Put { value: &[u8] }` is unrepresentable; `Document` has no public `From<&[u8]>`
- Unvalidated compact bytes fail closed on `Document` decode (WAL replay / Get copy-out)
- PathOp::Set value is `Document`, not `&[u8]`
- SQL `WHERE` on a nested path does not JSON-parse or flatten
- Increment of a root `i64` `N` vs a nested path to `i64` `N`; wrong shape ⇒ `SystemFailure`
- Increment of stored `f64` or tagged decimal ⇒ `SystemFailure` (no coerce, no decimal ADD)
- Increment of missing/expired creates `i64`, not `f64` / decimal
- SQL `UPDATE n = n+1` on a decimal/`f64` node does not Get+Put ADD
- SQL `UPDATE SET status = ? WHERE pk = ?` is PathOp::Set (not Get+Put of the whole item)
- Transact of two keys: one coordinator Commit; Get of either key after ACK sees the write
- Transact Predicate false on one item: no Commit; neither item published
- Transact of 101 identities ⇒ CeilingExceeded { ceiling: 100 }, not SystemFailure, not a silent prefix
- Duplicate (table_id, EngineKey) in one Transact ⇒ SystemFailure
- query() stops after QuerySpec.limit matching rows; limit 0 or 101 ⇒ SystemFailure
- query() page then start_after is the only resume; re-scan from the start of WHERE as a mutation window is unrepresentable
- put / delete / increment is Transact of 1 (same Commit path; no second machine)
- PathOp::Set creates missing M ancestors; wrong-shape ancestor ⇒ SystemFailure
- PathOp::Remove of a missing path succeeds; does not Delete the item
- Coordinator Isolated: unpublished abandoned; no item published
- Crash after coordinator Commit before the other item owner publishes: redo publish; ACK after that publish
- Filter / SQL `WHERE` on `address.city` / `items[0].sku` without JSON parse or flatten
- Contains on SS/NS/BS is membership; on S is substring; needle kind mismatch ⇒ false
- Size on SS/NS/BS is member count
- Duplicate SS members at encode ⇒ SystemFailure
- DocumentPath that indexes SS/NS/BS is unrepresentable (`tags[0]` is not Predicate)
- DocumentPath map key containing `.` is one step (not split on dots)
- Nesting depth 33 ⇒ `SystemFailure`
- Packed structs: `size_of::<CoreCommand>() == 64`, `align_of::<CoreCommand>() == 64`; `MetadataRecord` size 32, align 8; no native `u128` fields
- Put publishes `CoreCommand.physical_slot` (slot or first page of a contiguous run); no second alloc or payload memcpy
- Page-backed (`used > 2048`): `layout_len = ceil(used/4096)*4096`; header at first page offset 0; Get pins the whole run; no 4 KiB or 16 KiB size class; **Put** WAL embeds the full run; **Patch** WAL is PathOps not the after-image; ACK does not wait on page persist
- PathOp::Set of one field on a large item: WAL bytes are that fragment, not the whole after-image; replica redo applies PathOps onto the stored item
- Empty-path Set is Put of that document (full image on WAL)
- Filter / project named paths skip unused compact siblings (no whole-tree decode)
- CeilingExceeded { ceiling: 100 } vs { ceiling: 1_048_576 }: callers read the field
- Backfill is cursor + posting WAL + sync, not Transact; Query Isolated until both complete
- INCLUDE covering attributes on a v1 index WAL are unrepresentable
- WAL ACK is quorum **Q** of **N**; `N=5` Put ACKs at 3 persist completions; `N=7` at 4; a Ready host votes; a hardcoded RF of 3 is unrepresentable
- Primary Query with pk + sort-key **prefix** walks the primary tree; sort key is not a secondary
- Composite `(sk1, sk2)`: Query `pk + sk1 + sk2` / `pk + sk1` walk one tree; Query `pk + sk2` without `sk1` does not
- Nine sort-key components ⇒ fail closed
- Secondary whose hash key is pk: one item-owner WAL record; still counts as one of five
- Secondary whose hash key is another attribute: item WAL and index WAL in parallel; ACK waits for both; lazy fill after ACK forbidden
- Partial different-owner secondary persist then crash ⇒ recovery-undo; no ACK
- Caught-up replica Get does not send Primary Read Version Check; behind replica WALPull then serves
- Two cores on one host are not two WAL voters
- Configure with six secondaries ⇒ fail closed
- Configure with five secondaries each with a sort key ⇒ allowed (sort keys do not count)
- Unknown `table_id` ⇒ `SystemFailure`
- Two catalog names ⇒ two `table_id`s; same item pk does not collide
- Put without using `table_id` to choose secondaries (would write the wrong index) is unrepresentable — schema comes from `tables[table_id]`
- `query` with empty hash_key scans this owner’s tree for that table only (does not scatter; does not walk other slots on other cores)
- Unindexed Scan is one Ballista fragment per distinct `(host, core)` in `slot_owners`, not 16_384 slot fragments
- Query `SortOp::BeginsWith` / `Between` seeks the tree; does not scan the whole hash partition
- SortOp OR / N query() as one Query is unrepresentable
- SortOp missing pk equality is compile fail closed (not an Open hash scan)
- Filter Predicate::Or omits non-matching rows; does not Conflict
- get/query project two paths: copy-out omits other attributes
- query forward == false returns descending order of the same bound
- used > 1_048_576 ⇒ CeilingExceeded { ceiling: 1_048_576 }
- BatchWrite independent: one Isolated put does not abort the others
- Atomic batch of 2 keys is transact; 101 keys ⇒ CeilingExceeded { ceiling: 100 }
- SetIfAbsent on existing path leaves the value; Update ACKs
- ListAppend on missing path creates L of one
- PartiQL / change-stream shard opcodes are unrepresentable
- A second query-language compiler inside SkipprEngine is unrepresentable
- Query `filter` Predicate false omits the row; does not Conflict; does not persist
- Secondary Query `fetch_item == false` serves KEYS_ONLY posting; filter on a non-key path ⇒ `SystemFailure`
- Secondary Query `fetch_item == true` Gets the item (non-primary of the item owner); Isolated ⇒ Query Isolated
- Secondary Query `fetch_item` KeyNotFound omits the row; does not Isolated; does not return posting as document
- Full document bytes on a v1 secondary unpublished / index WAL are unrepresentable
- `sk2` SortOp without `sk1` in `sort_eq_prefix` ⇒ `SystemFailure`
- Wrap-only Filter after a full prefix stream is not the Query happy path
- Query `start_after` exclusive resume; later page MAY see a Commit that landed after page 1; snapshot LSN unrepresentable
- QuerySpec.limit 1..=100; one query() call does not stream past limit; SELECT without LIMIT pages the same way
- Engine OFFSET skip-N is unrepresentable
- SQL `WHERE pk = ? AND attr = ?` (attr not a key): QuerySpec hash + Predicate, not a full partition scan then DF-only filter
- Multi-partition Scan does not PRVC and does not walk gossip CacheFill; picks a non-primary, waits WALFill/WALPull, then walks; does not Scan the write primary as a skip
- SQL `WHERE pk = ?` does not scatter; serves a non-primary after WALFill; `UPDATE n = n+1 WHERE pk = ?` is one Increment on `i64`
- Indexed Query / SQL residual does not pin the write primary to skip catch-up
- SQL string is not a `CoreCommand`; planner is off the Put ACK path
- `restore_table` of a complete `pitr_seq` is deterministic; incomplete seq Isolated; fence Isolates Puts
- `restore_table` does not re-evaluate Predicate; does not take a wall-clock argument
- Object mutation persists via host-side WAL in the owner process; no HTTP/RPC to another Skippr process to ACK
- Send completion is NEVER the ACK path (fake log in `cargo test`; production SPDK preferred, then io_uring / kernel TCP bytes)
- `G` that only changes `live` does not move a sticky healthy owner
- Majority of N persist: ACK; below majority: `Isolated`
- Crash after coordinator Commit, before coordinator / item-owner publish: redo publish, no second apply
- Crash after coordinator Commit: index Query CommitLookup then apply; Query serves
- Crash before coordinator Commit: index unpublished abandoned after CommitLookup absent; Query does not serve
- Coordinator Isolated: index Query with unpublished returns Isolated
- Index/session WAL has no Commit record after successful Put / Transact
- WALFill send does not client-ACK; WALPull on a behind replica then serves
- `EngineKey` is hash_key + sort_key[0..=8]; trait takes `EngineKey`, not `&[u8]`
- Slot from `slot_index(HashKey)` only; `object_id` from `object_id(EncodedIdentity)`; directory from `directory_start(EncodedIdentity)`
- Compile-fail: `slot_index` of encoded identity; `directory_start` of `HashKey` or `object_id` lo; `ObjectId` as `SlotIndex`
- Two items same hash_key, different sort_key: distinct `object_id`, same slot owner
- Two items same EngineKey, different `table_id`: distinct `object_id`
- Directory compares full encoded EngineKey after a hash hit
- `sort_key.len() > 8` ⇒ `SystemFailure`
- Owner loop does not block on the device wait (completion on a bounded ring)
- `cargo test` MAY use a fake log; SPDK not required for unit correctness
- Opcode 0x01 (deleted CacheFillAck) is dropped and never delays ACK
- Primary Read Lease enabled: new primary does not publish before 2 × L fence wait
- Primary Read Lease disabled: no lease fence wait
