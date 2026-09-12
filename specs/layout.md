# SkipprDB layout

Normative packed layouts. Parent: [skipprdb.md](./skipprdb.md).

Integer fields in records, directory words, `CoreCommand`, WAL records, and the internal cluster wire are **little-endian**. Cluster hosts are x86_64 (**D57**).

Three sizes are independent. **MUST NOT** collapse them to a universal 8 KiB chunk.

| Grain | Size | Role |
|-------|------|------|
| Command | 64 B, align 64 | `CoreCommand` — one CPU cache line ([datapath.md](./datapath.md)) |
| Record header | 64 B, align 8 | Published object prefix — one cache line |
| Cache slot | size class, `n × 64` | DMA / cache payload for objects that fit a class |
| Cache / B-tree page | **4096 B** | Grain for page-backed objects, B-tree leaves, and `O_DIRECT` / SPDK I/O. Same number as an x86_64 OS page and a **4Kn** NVMe logical sector. |
| WAL record | command form, group-committed | Durability ([wal.md](./wal.md)). **MUST NOT** a 90_000-byte value split. |

**Why 64, not 72, 73, or 168.** x86_64 cache lines are 64 bytes. The command and the record header each occupy **exactly one line** so the owner can load version and flags without pulling key/value through L1. 73 would straddle two lines. 72 was an earlier draft that stuffed tenant and namespace into the engine; SkipprDB **MUST NOT** do that. 168 is more than two lines and buys nothing for the hot check. Padding **inside** the 64-byte header keeps `u16`/`u32`/`u64` on their natural alignments.

**Native `u128` is forbidden in packed structs.** A Rust `u128` has 16-byte alignment. Putting one in a `#[repr(C)]` struct inserts padding, so a “64-byte” command becomes 128 bytes and a “32-byte, align 8” metadata line cannot exist. 128-bit object ids **MUST** be `[u8; 16]` (or two `u64`s). That is packed, DMA-reachable, and still 16 bytes of identity. Zero-copy means the NIC or peer writes into `base + offset`; the owner’s hot path reads the 64-byte header or the 32-byte metadata line without waiting on a device round.

## 1. Identity and hashes

`cluster_key` is a 16-byte SipHash key **internal to SkipprDB**. It is **not** an implementing-system config, not an env knob, not a controller-vault object.

Stamp: CSPRNG on the **first** cluster-view persist when the field is **absent** (empty-create / `G = 1` proposer). Same unpublished + coordinator Commit as the rest of cluster-view ([wal.md](./wal.md) §3). If the record **already has** a key, **MUST NOT** generate another. Reboot, JOIN, and replacement hosts **load it from WAL** (peers WALFill/WALPull). **MUST NOT** a compile-time constant (a public key makes directory/slot hashes attacker-chosen). **MUST NOT** a rotate op. **MUST NOT** destroy a healthy cluster to “rekey.” Digest mismatch ⇒ `SystemFailure` (do not remap). Not data-at-rest encryption. ACK is durable WAL — **MUST NOT** treat the cluster as ephemeral RAM.

v1 cluster-view holds membership + this key. **MUST NOT** a Postgres-style GUC / admin-SQL surface for impl knobs. Product catalog is `configure` / named tables, not `SET cluster.foo`.

Hash function: **SipHash-2-4**.

```text
DOMAIN_SLOT    = 0x01
DOMAIN_OBJECT  = 0x02
DOMAIN_MAP     = 0x03
DOMAIN_SESSION = 0x05
```

Keys are **`EngineKey`**, not opaque `&[u8]`. Identity is **`(table_id, EngineKey)`**:

```text
table_id: u16                 # index into StoreConfig.tables; on every op
EngineKey = hash_key + sort_key[0..=8]
```

**Encoding** (little-endian; this is the `key` blob at record offset 64, length `klen`):

```text
table_id:  u16
hash_klen: u16
hash_key:  [u8; hash_klen]
sk_count:  u8                 # 0..=8
pad:       u8                 # MUST be 0
for i in 0..sk_count:
    sk_klen: u16
    sk:      [u8; sk_klen]
```

`sk_count > 8`, nonzero `pad`, truncated component, or encoded length `> 65_535` ⇒ `SystemFailure` before DMA. **MUST NOT** a separator that lets `a|b` collide with `ab`. **`table_id`** selects the engine catalog row. Fronts **MUST** put tenancy in the **composite catalog name**, not in `hash_key`. SkipprDB **MUST NOT** a tenant type. **MUST NOT** infer `table_id` from `hash_key`.

```text
slot = siphash_2_4_64(cluster_key, DOMAIN_SLOT || hash_key) & 0x3FFF   // 16384 slots; hash_key only
# secondary owner uses the same function on that index’s hash key (pk-hash secondaries colocate)
index_slot = siphash_2_4_64(cluster_key, DOMAIN_SLOT || secondary_hash_key) & 0x3FFF
session_slot = siphash_2_4_64(cluster_key, DOMAIN_SESSION || session_id) & 0x3FFF

encoded = identity encoding above (includes table_id)
lo = siphash_2_4_64(cluster_key, DOMAIN_OBJECT || 0x00 || encoded)
hi = siphash_2_4_64(cluster_key, DOMAIN_OBJECT || 0x01 || encoded)
object_id = [u8; 16] with lo in bytes 0–7, hi in bytes 8–15 (little-endian halves)
```

Call sites **MUST NOT** write those concatenations. They **MUST** call the typed helpers in [§1.1](#11-typed-hash-api). The formulas above are the **only** bodies of those helpers.

The directory **MUST** still compare **full encoded identity** (`table_id` + EngineKey) after a hash hit. Hash is not identity. Two items with the same `hash_key` and different `sort_key` **MUST** be distinct `object_id`s and **MUST** share the same slot owner. Two items with the same EngineKey and different `table_id` **MUST** be distinct `object_id`s (they **MAY** share a slot).

If two distinct encodings ever produce the same `object_id` (SipHash collision), SkipprDB **MUST** return `SystemFailure` and **MUST NOT** insert the second key. **MUST NOT** chain metadata lines. **MUST NOT** mix versions. With SipHash-2-4 and a secret `cluster_key` this is treated as a fault, not an expected case.

**MUST NOT** a global 256 B key cap in SkipprDB. `klen` is `u16`, so encodings longer than 65_535 bytes **MUST** fail closed (`SystemFailure`) at encode. **Item used-bytes ceiling is `1_048_576`** (`HEADER_LEN + klen + vlen`). Over ⇒ `CeilingExceeded { ceiling: 1_048_576 }`. Cache objects **MUST** fit in one size class with the header and value ([§3](#3-cache-size-classes)). Larger objects occupy contiguous 4 KiB page runs (at most **256** pages) and persist as WAL commands plus B-tree leaves ([wal.md](./wal.md)). Callers **MAY** enforce a **stricter** cap. **MUST NOT** 90_000-byte value splits.

### 1.1 Typed hash API

Illegal mixes **MUST** be unrepresentable. SipHash of an arbitrary `&[u8]` is **private** to this module.

```rust
/// EngineKey.hash_key bytes only. Not encoded identity. Not sort_key. Not table_id.
pub struct HashKey<'a>(pub &'a [u8]);

/// Length-prefixed `table_id` + EngineKey ([§1](#1-identity-and-hashes) encoding).
pub struct EncodedIdentity<'a>(pub &'a [u8]);

/// 14-bit index into `slot_owners`. Not a directory bucket. Not object_id.
#[repr(transparent)]
pub struct SlotIndex(u16); // 0..=16383

/// Directory probe start (already masked to `max_keys - 1`). Not object_id[0:8].
#[repr(transparent)]
pub struct DirectoryStart(u64);

/// Metadata / PRVC / probation identity. Packed `[u8; 16]`, not native `u128`.
#[repr(transparent)]
pub struct ObjectId(pub [u8; 16]);
```

**MUST NOT** `From` / `Into` between `SlotIndex`, `DirectoryStart`, and `ObjectId`. **MUST NOT** `ObjectId` field access that yields a `DirectoryStart`. **MUST NOT** a public `siphash(domain, bytes) -> u64` for call sites.

The **only** constructors:

```rust
fn slot_index(cluster_key: &[u8; 16], hash_key: HashKey<'_>) -> SlotIndex;
fn session_slot_index(cluster_key: &[u8; 16], session_id: &[u8; 16]) -> SlotIndex;
fn directory_start(
    cluster_key: &[u8; 16],
    encoded: EncodedIdentity<'_>,
    max_keys: u64,
) -> DirectoryStart;
fn object_id(cluster_key: &[u8; 16], encoded: EncodedIdentity<'_>) -> ObjectId;
```

`slot_index` **MUST NOT** take `EncodedIdentity` (would put `table_id` / sort key into routing). `directory_start` and `object_id` **MUST NOT** take `HashKey` (would alias two tables or two sort keys). Secondary routing is `slot_index(..., HashKey(secondary_hash_key))` — same type, same domain `DOMAIN_SLOT`.

Compile-fail **MUST** cover: `slot_index(encoded)`, `directory_start(hash_key)`, `directory_start(object_id.0[0..8])`, passing `ObjectId` where `SlotIndex` is required, passing `SlotIndex` as `CoreCommand.object_id`.

## 2. Published record

One aligned block. **MUST NOT** mutate after publish. Cache blit copies this image without size-class pad on the wire (pad is RAM-only).

```text
offset  size  field
0       8     version: u64
8       2     flags: u16
10      2     klen: u16
12      4     vlen: u32
16      8     expire_at: u64          // unix milliseconds; 0 = no expiry
24      16    last_op_id: [u8; 16]    // last applied mutation id (Put, Delete, Increment)
40      4     record_crc32c: u32     // CRC-32C of the used record with this field zeroed
44      16    unpublished_session: [u8; 16]  // DMA-in only; MUST be zero on a published record
60      4     reserved: [u8; 4]              // MUST be zero. Keeps header = 64 B.
64      klen  key                 // EngineKey encoding ([§1](#1-identity-and-hashes))
64+klen vlen  value               // typed document ([§2.1](#21-document-value))
        …     pad to size class (RAM only; MUST NOT appear on the cluster wire)
```

`HEADER_LEN = 64`. `used = 64 + klen + vlen`. `layout_len` for metering = size-class size (padded) or `ceil(used/4096)*4096` for page-backed objects. `logical_len` for `SlotView` = `used`.

`record_crc32c` covers the **whole used record** (header + key + value, not RAM pad). Compute with bytes 40–43 set to zero, then store the CRC there. **MUST** verify on WAL replay, page load, CacheFill apply, and Get copy-out. Mismatch ⇒ `SystemFailure` (do not serve, do not publish).

The owner reads `unpublished_session` from the DMA image, then **MUST** zero those 16 bytes before publish and before the published `record_crc32c`. Session identity is not user data. **MUST NOT** put tenant or namespace in this field.

**Unpublished `Predicate` trailer.** When `CoreCommand` flags bit 2 is set, a length-prefixed compact `Predicate` ([engine.md](./engine.md) §2.1) follows the unpublished **command body** (Put: document; Patch: PathOps) (`used` .. `used + 4 + plen`, little-endian `u32 plen`). The owner **MUST** evaluate it against the stored item, then **MUST NOT** include those bytes in the published `vlen` / `record_crc32c`. Missing trailer when bit 2 is set ⇒ `SystemFailure`. Trailer on a published record ⇒ `SystemFailure`.

Offsets 0, 8, 12, 16, 24, 40 are naturally aligned. Remaining reserved bytes are not product fields.

### Flags (`u16`)

| Bit | Name | Meaning |
|-----|------|---------|
| 0 | `TOMBSTONE` | Delete / TTL sweeper image. Get ⇒ `KeyNotFound`. |
| 1–15 | reserved | **MUST** be zero on publish. Nonzero ⇒ `SystemFailure`. |

### Delete

Publish a tombstone at `expected + 1` in the **smallest class that fits** `HEADER_LEN + klen` (`vlen = 0`). Recreate **while the tombstone still exists**: Put with `Expected::Version(tombstone.version)`. Dropping that directory entry (vacuum of the cache copy, or CLOCK evict) **MUST** backshift the probe chain ([§4](#4-directory)). **MUST NOT** leave EMPTY in the middle of a live walk.

### Vacuum

The owner **MAY** later remove a tombstone from the B-tree and from the cache (vacuum): one WAL record that compare-and-sets on the stored version and **clears** the object (and same-owner secondary postings) only if the stored version is still the tombstone’s version. **MUST NOT** clear the cluster-view record. **MUST NOT** clear session rows.

After vacuum the key is **absent**. That is a new history:

- `Expected::Version(v)` with `v > 0` **MUST NOT** recreate the object. The version compare sees “absent” and **MUST** return `KeyNotFound` (deleted). The old version number lost the compare; it does not become version 1.
- `Blind` or `MustNotExist` **MAY** create again at version **1**. That is a new object, not a continuation of the vacuumed history.
- A stale in-flight persist whose `v_base` is the pre-vacuum version **MUST** fail the same way (`KeyNotFound` or version conflict), never clobber a new generation.

Vacuum itself is a compare-and-set, not a blind clear.

### Expiry

**Purpose.** Optional per-object lifetime: after `expire_at`, Get **MUST** behave as `KeyNotFound` (the object is not live). Fronts **MAY** use this for session keys, scratch objects, or item expiry. SkipprDB **MUST NOT** be a scheduler, cron, or queue. SkipprDB expiry is **linearizable** with other Gets/Puts on that key. Queue visibility, delay, and “run at time T” belong in a product front.

`expire_at = 0` means **no expiry** (immortal until Delete or vacuum). A non-zero value is unix milliseconds in the **record header**, also copied onto the B-tree version line — as far in the future as `u64` allows. The engine **MUST NOT** invent a default, **MUST NOT** clamp, and **MUST NOT** a `ttl_cap_ms` / `ttl_default_ms`. A front that wants “everything dies in 24h” or “TTL at most one year” stamps or rejects **before** DMA; that is product policy, not SkipprDB.

There is **no** TTL argument on `put`. A caller **MAY** copy a document attribute into header `expire_at` before DMA. **MUST NOT** drop `expire_at` from the 64-byte header: Primary Read Version Check reads version + live/dead without pulling the blob. Document `N`/`S` fields are for Filter/SQL, not a second TTL clock.

**Authority is the partition primary.** Cache nodes **MUST NOT** compare `expire_at` to their own clock. The primary compares `expire_at` to **its** clock (deterministic tests inject that clock). Version compare-and-set still does not use a clock as the OCC token. Classifying **expired vs live** on that primary clock **MUST** happen **before** choosing `v_base`, on Get and on write.

This is the same cheap in-memory RPC as **Primary Read Version Check**: the owner reads the 64-byte record header on the slot (version + `expire_at`), not the value. The reply carries live vs expired. One extra flag on a round-trip you already make. 100% the same live/dead bit on every node.

**Expired is absent.** Once `expire_at != 0` and `expire_at <=` primary now, the object **MUST NOT** be a write base. That generation cannot come back:

- Get ⇒ `KeyNotFound` (no free on that path).
- `Expected::Version(v)` ⇒ `KeyNotFound`. **MUST NOT** publish `v + 1`. **MUST NOT** a Blind Put at `version + 1` of the expired record (that was revive; it is forbidden).
- `Blind` / `MustNotExist` / Increment **MAY** create a **new** object at version **1** only after **Clear** of the object (and same-owner secondary postings) in the **same** WAL record (same as vacuum, then create). That is a new history, not a continuation.
- Delete of expired ⇒ `KeyNotFound`. **MUST NOT** publish a tombstone at `N + 1` (that continues the dead chain).

The B-tree version line **MUST** carry `expire_at` so the write can decide this without loading the blob ([§7](#7-durable-keys-sessions-and-cluster-view)). Stored `expire_at` **MUST** equal the published header.

**Sweeper (space, not the invariant).** The invariant does **not** wait on a background job. A bounded owner-loop batch (v1 ceiling **64** candidates per turn, piggyback on the CLOCK cursor) **MUST** **vacuum** still-present expired LIVE records: compare-and-set on the stored version, **Clear** the object if `expire_at` is still past and the version is unchanged. **MUST NOT** TTL-tombstone at `version + 1` (explicit Delete still tombstones). **MUST NOT** vacuum on the Get that noticed expiry. **MUST NOT** a full-directory scan inside Put.

Clock skew between hosts **MUST NOT** change whether a Get or write sees live vs dead. Only the primary’s clock counts.

### Increment packing

Increment targets a stored **`i64` `N`** at a **path** ([engine.md](./engine.md) Increment): empty path = root; otherwise walk `M` keys and `L` indexes. On DMA that node is tag-`i64` + little-endian `i64`, **not** a JSON string and **not** a decimal. Stored `f64` / tagged decimal at that path ⇒ `SystemFailure` (no coerce). Typical fit is the 128 B class when `klen` + document size is small. **MUST NOT** JSON-encode. **MUST NOT** decimal ADD on this path.

### PathOp packing

`PathOp::Set` / `Remove` / `Increment` / `SetIfAbsent` / `ListAppend` apply on the stored compact document in the **same** unpublished persist as Put ([engine.md](./engine.md) §2.2). Set writes a compact document **node** (not JSON, not the whole item). Increment packing is unchanged ([Increment packing](#increment-packing)). The unpublished **command** is the PathOp list (path + fragment). **MUST NOT** log the whole item after-image. Publish still holds the after-image in DMA (apply, then directory). Empty-path `Set` = Put of that document. **MUST NOT** a pointer-only Put that names pages not yet on disk.

### 2.1 Document value

The value is a **typed document**, not opaque bytes. Logical types:

| Kind | Meaning |
|------|---------|
| `NULL` | null |
| `BOOL` | bool |
| `N` | number |
| `S` | utf8 string |
| `B` | binary |
| `L` | list of documents |
| `M` | map string → document |
| `SS` / `NS` / `BS` | sets of `S` / `N` / `B` |

`M` and `L` **MUST** recurse (same kinds at every level). Nesting depth **MUST NOT** exceed **32**. That **is** nested data: there is no second encoding.

Sets are **membership**, not a DF set type. Encode **MUST** reject duplicate members (`SystemFailure`). Compact order of members is **stable** (the order they were encoded) so an Arrow `LIST` view has a defined `[0]`. That index is **not** a DocumentPath step and **not** Predicate.

**SQL / Arrow.** `M` → `STRUCT`, `L` → `LIST`, `SS`/`NS`/`BS` → `LIST` of `S`/`N`/`B`. Uniqueness is the write invariant. Membership (`CONTAINS` / `array_has`) and `size` **MUST** push to `Predicate` ([engine.md](./engine.md) §2.1). Index into a set (`tags[0] = 'bar'`), set-equality of two columns, and set-algebra (`UNION` / `EXCEPT` / `INTERSECT` of set columns) are **layer-3 DataFusion residual** or **not v1** (set-algebra SQL **MUST NOT** be v1). Residual **MUST** walk the Arrow view of the compact document — **MUST NOT** JSON parse.

**Write API.** `SkipprEngine::put`, `Mutation::Put`, and `PathOp::Set` take **`&Document`** ([engine.md](./engine.md)). `Document` is the compact encoding of this tree. **MUST NOT** a public `From<&[u8]>` or a Put of unvalidated bytes. The engine encodes `Document` onto DMA/WAL as this compact binary (still bytes on the device). Get / `SlotView` is the pinned DMA image; copy-out at the edge **MUST** decode fail-closed to `Document`.

A **path** addresses a node: empty = the root; then tagged steps (`M` key or `L` index). Surface syntax `address.city` / `items[0].sku` is wrap/SQL sugar; the engine path **MUST** be tagged steps so a map key that contains `.` is one step. **MUST NOT** a path step that indexes `SS`/`NS`/`BS` (`tags[0]` is SQL residual). Write `Predicate`, Query post-filter, SQL `WHERE` / `SELECT`, Increment, and PathOp SET/REMOVE **MUST** share this walk on the binary document. A root that is not `M` is still a document (one anonymous value). **MUST NOT** flatten nested maps/lists into a parallel relational schema. **MUST NOT** treat only top-level `M` keys as the SQL/Filter model.

**DocumentPath** (little-endian): `u8 nsteps` (`0..=32`) then `nsteps` steps. Step tag `0` = map key (`u16` length + utf8); tag `1` = list index (`u32`). `nsteps > 32` or depth > 32 while decoding a document ⇒ `SystemFailure`.

SQL **MUST** see the item as this nested document (Arrow `STRUCT` / `LIST` matching `M` / `L`; `SS`/`NS`/`BS` as `LIST`). Top-level `M` keys are the first-level field names; nested fields are struct fields and list elements, not a later add-on.

**DMA / WAL encoding** is compact binary (tag + length, little-endian), recursive for `M`/`L`. **MUST NOT** JSON documents, **MUST NOT** JSON numbers as strings on the page. `N` on DMA is a tagged tower: `i64` **or** `f64` **or** a tagged decimal. Filter / SQL compare **MAY** compare numeric `N` tags without mutating the stored tag. **Increment** **MUST** use only the `i64` tag ([engine.md](./engine.md) Increment). DataFusion **MUST** filter a nested path without a UTF-8 parse. Product JSON wires are wrap serialization only.

**Path walk is byte-range skip.** `M`/`L` entries are length-prefixed. Filter / Predicate / project / PathOp **MUST** walk only named DocumentPaths: skip unused sibling payloads by their lengths. **MUST NOT** deserialize the whole item into a heap tree to eval one path or copy-out a subset. Semantic order: filter on **stored** path values, then project copy-out. “Full document” means stored bytes, not a fully decoded tree. SQL DF residual **MUST** extract only columns the residual names the same way.

**MUST NOT** a second document type (Arrow IPC as a sibling store). Arrow arrays **MAY** be built from this binary at the SQL fragment; that is a view, not a second authority.

## 3. Cache size classes

```text
128, 256, 512, 1024, 2048     // each n × 64; packed RAM only
```

`class_id` 0..=4. **MUST NOT** a 4 KiB or 16 KiB size class. 4096 is the **page grain**, not a slab.

Admission: smallest class with `class_size >= used`. Header + key + value that fit a class use that class. `used > 2048` uses **page-backed** storage in the same HugePages region ([§3.1](#31-page-backed-objects)).

Pad to class. **Pad is the RAM meter.**

These five classes stay packed for RAM density. They are **not** 4Kn I/O units. Doubling through 2 KiB keeps worst-case pad at about half a slot (a 1025-byte record takes 2 KiB, not 4 KiB). Checkpoint and WAL I/O **MUST** write **whole 4 KiB pages** (pad the containing page), never a 128-byte or 2 KiB sector write.

### 3.1 Page-backed objects

Page-backed means `used > 2048` (does not fit the 2 KiB class). It is the **same published record** (64-byte header, then key, then value) laid out as a **linear byte image** over consecutive 4 KiB pages. It is **not** a linked inode, not a scatter of far-apart pages, not a 16 KiB slab, and not one record per page. A 3 KiB object is **one** page (`page_count = 1`). A 16 KiB object is four pages. There is no separate 4 KiB or 16 KiB free list — those would duplicate `page_count = 1` and `4`.

```text
page_count = ceil(used / 4096)
layout_len = page_count * 4096     # RAM meter; last page padded
```

**Why 4096, not 512.** Linux on these hosts (**D57**, x86_64) uses 4 KiB pages. Filesystems (ext4, XFS) use 4 KiB blocks. **4Kn** NVMe exposes a 4096-byte logical sector: reads and writes **MUST** be 4 KiB-aligned and a multiple of 4 KiB, or the drive rejects them or does a read-modify-write. Older 512e drives still have 4 KiB physical media behind a 512-byte logical lie — the same unaligned write is expensive. SkipprDB therefore treats **4096 as the disk and DMA grain** so WAL and B-tree pages `O_DIRECT` / SPDK without a memcpy reshape. **MUST NOT** pick 4096 because Redwood’s page is 4 KiB.

**Zero-copy rule (same as a size-class slot).** The proxy **MUST** allocate **one contiguous run** of `page_count` pages (`first_page … first_page + page_count - 1`) in the owner’s arena and DMA the payload into that run. The 64-byte header sits at offset 0 of the first page (4 KiB-aligned and 64-byte-aligned). `CoreCommand.physical_slot` is that **first page index**. `CoreCommand.layout_len` is `page_count * 4096`. The owner **MUST** transfer that run (stamp version / `last_op_id` / CRC on the header in page 0). **Put** of a page-backed item: the WAL command **MUST** embed this whole image ([wal.md](./wal.md) §4). **Patch** that grows into a page run: WAL is still the PathOps; the after-image lives in DMA for publish, not in the log. **MUST NOT** a second alloc for Put. **MUST NOT** memcpy pages together to publish. **MUST NOT** a linked list of non-adjacent `page_index` values for one object (that cannot be one DMA region).

If the arena cannot supply a contiguous run (fragmentation) ⇒ fail closed or reclaim until a run exists. **MUST NOT** scatter-gather around holes as the published image.

Get: pin the **whole run**; TX DMA from `base + first_page * 4096` for `logical_len` bytes. Wire **MUST NOT** send last-page RAM pad.

The WAL persists a **command** that names this run ([wal.md](./wal.md) §2). Checkpoint later writes the 4K leaves with `O_DIRECT`. **MUST** cache the whole object. **MUST NOT** cache a subset of leaves without overlay for dirty memory.

## 4. Directory

Open addressing. Pre-sized. **MUST NOT** resize in v1. **MUST NOT** a B-tree, DashMap, or a mutex on this map. Owner/apply is the only mutator.

This table is **not** a sorted key range. SipHash picks a **start bucket**. Keys that sort together in a B-tree are not neighbours here. Point Get uses this directory; Query uses trees ([indexes.md](./indexes.md)).

```text
max_keys = next_pow2(2 * (cache_quota_bytes / 128))   # multiple of 8 (SIMD groups)
```

`2 ×` so that when published RAM sits at the high watermark (~87.5% of quota) even in the all-128-byte case, directory LIVE load is **about half**. Walks stay short. Empty buckets still exist **near typical start points**, not only after a monster clump. Example: 32 MiB quota ⇒ 524_288 buckets × 8 B ≈ 4 MiB directory.

**MUST NOT** a 32-step (or any small) probe cap that fails insert while other regions are empty. **MUST NOT** size at `quota / 128` (that is ~87% directory load at the RAM watermark — clumps grow, inserts fail while the table still has holes).

Start bucket = `directory_start(cluster_key, encoded, max_keys)` ([§1.1](#11-typed-hash-api)). **MUST NOT** `object_id` bytes 0–7. **Linear probe** (`+ 1 mod max_keys`). Lookup stops at the first **EMPTY** in probe order. Insert lands in that EMPTY.

**Backshift on evict.** When the owner removes a LIVE directory entry (CLOCK, vacuum of a cache copy, replace-in-place that moves the key), it **MUST** slide later keys in that walk back so the hole closes — like books on a shelf. After the owner turn, the walk is LIVE…LIVE then EMPTY. **MUST NOT** `DIR_TOMBSTONE` as a lookup marker. **MUST NOT** publish EMPTY in the middle of a chain (Get would stop too soon). Each bucket store is an `AtomicU64`; a concurrent Get sees the old word or the new word, never a torn record.

**SIMD groups.** Each bucket is 8 bytes; a CPU cache line is 64. The table **MUST** be 64-byte aligned and a multiple of 8 buckets. Lookup **MUST** search **eight tags in one line** (x86_64 SIMD / equivalent), then the next line, in probe order, until it finds the key or EMPTY. SIMD does not change where the hash starts or that this is still linear probing. It makes a short walk one memory fetch per line instead of eight scalar loads.

Each bucket is `AtomicU64`:

```text
bits [63:62]  tag:
                00 EMPTY
                01 LIVE
                10 MUST NOT (SystemFailure if observed; discarded DIR_TOMBSTONE)
                11 MUST NOT (SystemFailure if observed)
bits [61:59]  class_id 0..=4, or 7 = page-backed (LIVE only).
                5 and 6 MUST NOT appear (SystemFailure if observed)
bits [58:58]  REF (CLOCK; Get hit / publish set; victim scan clear-and-skip)
bits [57:32]  MUST be zero
bits [31:0]   slot_index or first page index
```

Get: load, probe, follow LIVE, compare **full encoded EngineKey**.

Directory full means a probe found no EMPTY (should not happen if watermarks and 2× sizing hold). If it does and nothing published/unpinned is evictable ⇒ `SystemFailure`. **MUST NOT** a full-table purge on the Put that noticed it.

## 5. Metadata line (`MetadataRecord`)

This is **not** the payload. It is the 32-byte resident index the owner uses to answer “what is the committed version, and where are the bytes?” without loading the blob. That is the zero-copy hot path: version proof stays in L1; DMA already placed the payload in a slot.

**These are not alternatives. All three rules stand. There is no choice among them.** Native `u128` is forbidden in packed structs. The metadata line is 32 bytes. The smallest payload **slot class** is 128 bytes.

```text
offset  size  field
0       16    object_id: [u8; 16]  # packed ObjectId; not DirectoryStart / SlotIndex
16      8     version: u64
24      4     slot_or_page: u32
28      4     layout_len: u32
```

32 bytes, align 8. **MUST NOT** use native `u128`. **MUST NOT** load payload to decide freshness.

Per-partition index of `object_id` → this line. Insert: if this `object_id` is already present and the stored slot’s **full key** is not byte-equal to the incoming key ⇒ `SystemFailure` (do not chain, do not overwrite). Primary Read Version Check is by `object_id`; that is safe only because a collision never shares the index.

One pinned thread owns a partition’s metadata and is the only publisher of those slots ([datapath.md](./datapath.md)).

## 6. HugePages arena

One memory region per NUMA node. Prefer HugePages; fallback anonymous `mmap` when HugePages are absent (laptop / `cargo test`). **MUST NOT** `malloc` per Put. No spill-to-heap. Admission = arena full.

Index math: `base + slot_index * class_size`, or `base + page_index * 4096`. The page plane is the same mmap. Consecutive `page_index` values are consecutive bytes.

NIC / peer DMA **MUST** target `base + offset` in the **partition owner’s** arena for that key. **MUST NOT** DMA into another NUMA node’s arena and copy onto the owner. Owner core **MUST NOT** pull the blob through L1 to decide OCC (header `version` on the same tick is allowed). **MUST NOT** a second slot or a second page run for the same write.

Page-backed objects occupy one contiguous run ([§3.1](#31-page-backed-objects)). **MUST** cache **whole objects**. **MUST NOT** cache a subset of B-tree leaves without the dirty overlay. Eviction of a page-backed object returns the **whole run** to the page free list (implementation **MAY** use a buddy allocator so runs stay coalescable). **MUST NOT** free a prefix of the run while Get still pins it.

## 7. Durable keys, sessions, and cluster view

Durability is the **WAL** plus B-tree pages ([wal.md](./wal.md)). Tree keys live on the **owner** named by the slot map. **MUST NOT** a foreign tuple encoding as the SkipprDB object store. **MUST NOT** a 90_000-byte value split.

| Class | Owner | Meaning |
|-------|--------|---------|
| Cluster view | membership WAL (one record for the engine) | `G`, digest, live hosts, `slot_owners`, `pins`. Not a user object. **MUST NOT** `replica_hosts`. |
| User object | **item owner** `hash(pk)` | Version line + 4K DMA body / page run. Same-owner secondary postings (secondary hash key = pk). |
| Secondary posting | **index owner** `hash(secondary_hash_key)` | Skinny KEYS_ONLY `(hash_key, [sk1, sk2, …], pk, [primary sk…])`. Own WAL unless hash key is pk. **MUST NOT** the item document. |
| Write session | **session owner** `hash(session_id)` | Retry ring + TTL. Own WAL. Not a user object. |

**MUST NOT** store the cluster view under a user `key`. **MUST NOT** a host-local view file as authority. **MUST NOT** store a session row in the item tree.

### Write session (retry ring)

Retry identity for **several SDK instances** is **not** `last_op_id` on the user object (that is only “who last won this slot”). It is a **session row** with a **TTL**, one durable row per SDK session, persisted as unpublished on the **session owner**; **coordinator Commit** is the decision ([wal.md](./wal.md) §3.1) when `session_id ≠ 0`.

```text
session_id →
  expire_at: u64              # unix ms; sliding; 0 forbidden on a live row
  n: u8                       # 0..=32
  entries: [SessionOp; n]     # ring, oldest first; pad n to 32 in RAM if useful
```

`SessionOp` (fixed, 40 bytes; **MUST NOT** native `u128`):

```text
offset  size  field
0       16    op_id: [u8; 16]
16      8     version: u64          # object version after this op
24      4     body_crc32c: u32      # CRC-32C of the applied used record (published image)
28      8     incr_value: i64       # Increment ACK; 0 for Put/Delete
36      1     kind: u8              # 1 Put, 2 Delete, 3 Increment, 4 Patch (PathOp SET/REMOVE/Increment)
37      3     pad                   # MUST be 0
```

v1 ceilings (not env knobs):

| Constant | Value |
|----------|--------|
| Ring depth | **32** last ops on that session |
| Sliding TTL | **24 hours** from last session write that committed (`expire_at = session_owner_now_ms + 86_400_000`) |

**MUST NOT** a forever `op_id → ACK` map. After TTL (or after the op falls off the ring of 32), a retry **MAY** apply again (same as Stripe/Mongo after their windows). Official SDKs **MUST** retry inside the window with the same `session_id` and `op_id`.

Two in-flight mutations from the **same** session that hit the session owner together **MUST** lose one persist and **retry that persist** on the session owner (bounded); that is **not** a user `Conflict` on the object version. Lazy expiry: if `expire_at <` **session-owner** now, treat the row as absent (empty ring) and `Clear` it in this persist when writing a new one. A bounded sweeper **MAY** `Clear` expired session rows. **MUST NOT** `Clear` cluster-view or user objects on that path. **MUST NOT** use session TTL as object `expire_at` or as a queue.

Zero `op_id`: **MUST NOT** read or write the session row. Zero `session_id` with non-zero `op_id` ⇒ `SystemFailure`. Non-zero `session_id` with zero `op_id` ⇒ `SystemFailure`.

### Session ring in RAM (positive cache)

The item owner **MUST** keep a pre-sized RAM copy of session rows it has seen (v1 ceiling **4096** sessions, same order as the in-flight table, no malloc). This is a **pass-through cache of the session row**, not authority.

**Positive hit only.** If RAM has this `session_id` and the ring contains this `op_id` with matching body/kind/crc ⇒ **ACK immediately**. **MUST NOT** wait for WAL. That is a cache of a durable ACK **this process already observed** (filled after session-owner read or after Commit). **MUST NOT** use RAM as TTL authority — durable `expire_at` is the **session owner**’s clock on the durable read. RAM **MUST NOT** ACK an entry this incarnation did not fill from durable.

**MUST NOT** treat a RAM miss as “this op never committed.” The session owner may already have the row. Miss or dropped RAM ⇒ read durable session on the **session owner**. After that read, fill RAM. Durable `expire_at <` session-owner now ⇒ empty ring (retry **MAY** apply again).

A **new** mutation (op not in the ring) **MUST** still persist the session row on the session owner in the parallel all-or-nothing set. RAM does not skip durability for first apply. After persist, the item owner **MUST** update the RAM ring to match what committed.

Fence, new primary, process restart: **MUST** drop the RAM session table (same as object cache). **MUST NOT** ACK a duplicate from empty RAM without a durable session read.

Evicting a RAM session entry **MUST NOT** `Clear` the session WAL. Next retry may be slower (session-owner read), not a new apply.

### Cluster view

```text
membership WAL →
  cluster_key: [u8; 16]   # create-if-absent; internal; not a vault field
  G: u64
  digest: u64
  live_count: u16
  live: [u16; live_count]     # sorted host_index
  slot_owners: [u16; 16384]   # sticky; not recomputed from live after G = 1
  pins: per-host CPU-id lists # [cluster.md](./cluster.md) §1.1
```

On load, use the stored `cluster_key` and check `digest == siphash_2_4_64(cluster_key, DOMAIN_MAP || encode(live) || encode(slot_owners) || encode(pins) || G)` ([cluster.md](./cluster.md) §2). Mismatch ⇒ `SystemFailure`. **MUST NOT** recompute `slot_owners` from `live` except as the `G = 1` proposer. **MUST NOT** an env / wrap copy as authority.

Absent record: no committed view yet (bootstrap). First COMMIT is compare-and-set from absent to `G = 1`.

Compare-and-set uses **`G`**, the same logical pattern as object version: read, persist only if the stored generation is older (or absent). Same `G` and same digest ⇒ idempotent success. Same `G` and different digest ⇒ abort (do not overwrite).

### Object version line

Let `body` be the published record **without** size-class pad (`used` bytes).

Every live or tombstone object **MUST** have a **version line** in the item-owner B-tree:

```text
version: u64
expire_at: u64     # 0 = no expiry; MUST equal body header; tombstone MUST store 0
```

Compare-and-set **MUST** read this line, **not** the whole blob. Expired vs live on a write uses `expire_at` here and the **primary clock**.

Absent version line means the key does not exist (never written, or vacuumed). The body is the 4K DMA image (size-class slot or page run). **MUST NOT** a second encoding of 90_000-byte parts.

Engine used-bytes ceiling is **1_048_576** ([§1](#1-identity-and-hashes)). A product **MAY** reject earlier. **MUST NOT** only a product cap and an unbounded engine.

### Recovery

New primary **MUST** replay WAL / load checkpoint for the key before writing it. Restore `version` from the version line. **MUST NOT** publish a version ≤ restored version. Missing version line ⇒ treat as absent (vacuumed or never existed).

## 8. Cache quota and eviction

The cache is a **pre-sized HugePages arena** plus a pre-sized directory. **MUST NOT** `malloc` per Put, per Get fill, or per eviction. Eviction returns a slot to a **free list**. There is no heap-alloc storm and no GC pause. Vacuum of durable tombstones is a different path (owner sweeper, bounded); it **MUST NOT** block the Put ring for a full-arena scan.

`cache_quota_bytes` is the store budget from `configure`. Give this **most** of the node’s HugePages: it is the working set. The engine keeps a **derived headroom** under that quota for unpublished in-flight DMA images (from the in-flight ceiling and size classes in use — auto-tuned, not an env knob). In normal operation a new write **MUST** take a free-list slot without evicting on that Put. If headroom is gone and nothing published/unpinned is eligible ⇒ fail closed before DMA (should be rare if watermarks work).

### Watermarks (not per-write purge)

Published occupancy (LIVE cache, not unpublished in-flight):

- **High watermark** — start reclaiming (auto-tuned under quota, v1 start when published ≥ ~87.5% of `cache_quota_bytes` minus headroom).
- **Low watermark** — stop (v1 ~75%). Hysteresis so one write does not evict one victim forever.

Reclaim runs on the **owner loop** as a **bounded batch** (v1 ceiling 64 candidates per turn, same order as the data batch). **MUST NOT** a stop-the-world “evict until it fits” inside Put. **MUST NOT** walk the whole directory every write.

### What other systems do (and what we take)

Redis approximates LRU by **sampling** (no linked list). Memcached uses per-slab LRU. Linux and many block caches use **CLOCK** (second chance): a hot page has a reference bit; the “oldest” pointer skips it and clears the bit — so a still-hot object is not evicted just because it has been in the cache a long time. Caffeine / CacheLib **W-TinyLFU** admit a new line only if it is **hotter than the victim** (one-hit scans do not flush the working set).

SkipprDB v1: **CLOCK (or sampled CLOCK) + size + admission**, not TinyLFU sketches and not a pointer LRU.

- Directory bit **58** is `REF` (CLOCK). Local Get hit or publish sets `REF`. A victim scan that sees `REF` **clears it and skips** (still hot).
- Among `REF == 0`, published, unpinned: prefer **larger** `layout_len` (cold × large).
- **MUST NOT** evict a victim that is still hotter than the **candidate** being admitted (compare `last_access_tick` / `REF`; if the candidate is a one-hit fill, it loses — do not evict the working set for it).
- Removing the LIVE directory word **MUST** backshift that probe chain ([§4](#4-directory)). **MUST NOT** leave a `DIR_TOMBSTONE`.

### Admission (fills vs writes)

- **Put/Delete/Increment** that just committed: the DMA slot **stays**. That write is hot. Do not drop it to “make room” on the same turn except via later watermark CLOCK.
- **Get miss fill:** see [§8.1](#81-get-miss-probation).

Eviction **MUST NOT** delete WAL records or checkpoint pages.

Durable disk meter = WAL + checkpoint page occupancy of that object, not replication factor ([metering.md](./metering.md)). No v1 compression axis.

### 8.1 Get-miss probation

First fetch of an `object_id` **on this node** (WAL/pages or `CacheFill`) **MUST NOT** insert LIVE in the main directory. Serve the client (caught-up replica, **Primary Read Version Check**, or a valid lease — probation is **not** a freshness proof), then deferred-free the fill slot.

The owner **MUST** remember that first sighting in a pre-sized **probation** table: **4096** entries (same order as in-flight and the RAM session cache), no malloc, not the main hash table. Each entry is `object_id` plus a hit count / tick. **MUST NOT** store a second copy of the payload. A scan of never-again keys therefore cannot occupy HugePages as LIVE cache.

A **second** fetch of that id **MAY** admit into the main directory, and only if hotter than the CLOCK victim ([§8](#8-cache-quota-and-eviction)). One-shot scans do not churn the working set.

If the first-fill slot is still in deferred-free and still pinned, the second Get **MAY** pin that slot instead of a second WAL/page read. That is opportunistic. After free, the second fetch reads WAL/pages (or a peer) again.

Probation full: drop the oldest / CLOCK victim **in probation only**. **MUST NOT** `Clear` durable state. **MUST NOT** skip Primary Read Version Check because an id is in probation. Restart / new primary: probation empty (same as the object cache).

## 9. Deferred-free and pin

```text
on directory swap:
    old.free_after_epoch = epoch + 2
    pin_count as tracked on the slab/page

sweeper:
    if now_epoch >= free_after_epoch AND pin_count == 0:
        return to free list
```

Get/blit **MUST** pin until **local** send completion. Front copy-out: pin, copy, unpin. Owner OCC that only reads `header.version` on the same tick needs no pin. **MUST NOT** pin waiting for a peer cache apply. **MUST NOT** a CacheFillAck. ApplyACK is not a SkipprDB ACK.
