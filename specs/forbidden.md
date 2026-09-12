# SkipprDB forbidden list

Closed. An implementation that does any item below is not SkipprDB. Parent: [skipprdb.md](./skipprdb.md).

## Consistency and ACK

1. Eventual reads, stale-ok, bounded-staleness, or a `ConsistentRead` / `CR` flag.
2. Write-behind. ACK before unpublished persist (quorum of **N**) + coordinator **Commit** + every item-owner metadata publish. ACK on B-tree page persist. ACK or a second apply while WAL persist is **unknown**. ACK on **local send completion** (kernel TCP send, SPDK Tx, vsock write). ACK on a minority of current **N**. Joint old∪new WAL quorum. A stored replica-set triple as a second vote beside **N**. A Commit record on a non-coordinator WAL. 2PC prepare/abort votes. Applying different-owner unpublished without coordinator CommitLookup. Abandoning that unpublished without readable coordinator logs showing absence. Serving or skipping unpublished as absent while CommitLookup is Isolated. N independent Commits for one **user transaction**. Transact of a silent prefix when a user transaction exceeds 100 identities. Mapping `CeilingExceeded` to `SystemFailure` without reading `ceiling`. Re-running `WHERE` from the start of the tree as a mutation window (must `query()` `start_after`).
3. ACK on local send completion, replica cache fill, WALFill, ApplyACK, or CacheFillAck.
4. An “ephemeral” profile, RAM-only durability, or any second ACK barrier (including a laptop RAM ACK). A compile-time persist fork. A memory-only commit marker. Primary Read Version Check as the write commit marker. Pointer-only WAL commands for page-backed **Put**. Logging the whole item after-image for PathOp **Patch**. Forcing B-tree page persist before ACK. Transact unpublished + coordinator Commit as `configure` backfill (must be durable cursor + posting WAL + sync). A hardcoded replica factor of 3 (ACK is quorum **Q** of current **N**).
5. Last-write-wins by wall clock. Wrap-only Get-then-Put as the atomic write-condition path. Wrap-only Get-after-ACK as `ReturnValues`. Copying a document onto `WriteAck` when `ReturnValues` is `None`. Wrap-only Filter after a full prefix stream as the Query happy path. Planning DF-only partition scan when `SortOp` / `Predicate` can express the conjunct. Query-language strings on `CoreCommand` or as engine `Predicate`. Evaluating write `Predicate` after ACK or in a second persist round. Holder TTL / a write-holder lease timer as the fence (`sleep(ttl)`). Batching user Puts behind a TTL. Primary Read Lease as a write-batching delay (it is a gossip **read** proof).
6. Gossip/invalidate as the only freshness proof. Per-read version RPC on a replica that already has `applied_lsn == commit_lsn`. Unindexed Scan on a gossip `CacheFill` copy. Primary Read Version Check as the Scan/Query happy path. Pinning Get, `query()`, or SQL (including DF residual) to the write primary to skip WALFill catch-up.
7. Serving because a slot is non-empty without a **caught-up WAL replica** proof **or** a **Primary Read Version Check** (or a valid **Primary Read Lease**). Comparing `expire_at` to a cache node’s own clock. Treating engine TTL as a queue, delay, or scheduler. Blind/`version + 1` **revive** of an expired live record. TTL sweeper publishing a tombstone at `N + 1` instead of vacuum.
8. Treating gossip cache copies as a write quorum, or waiting for a cache-copy majority before client ACK. Treating **WALFill** as a write quorum. Treating heartbeat majority, PREPARE_OK majority, owner-core L1, or MESI as the write/map commit marker (those are liveness / single-writer; Commit / `G` WAL CAS is who won). Fsync of heartbeat or PREPARE_OK. Serving or applying a cluster frame with a bad payload CRC, or a record with a bad `record_crc32c`. A single CRC over header+body with no separate header checksum (cannot trust `layout_len` first). Counting two cores on one host as two WAL voters.

## Architecture forks

9. Two databases pretending to be one product. A second commit path beside the WAL.
10. Runtime profile enum that mixes ACK barriers.
11. Universal **8 KiB** (or any single) chunk for all objects. 90_000-byte value split as SkipprDB durability. Leaving old sibling images beside the new layout without a same-commit clear.
12. `get_chunk` / `put_chunk` on `SkipprEngine`. Opaque `&[u8]` as the engine key (must be **`EngineKey`**). `put(&[u8])` / `Mutation::Put { value: &[u8] }` / public `Document::from(&[u8])` of unvalidated bytes (must be **`Document`**). Opaque bytes as the item **value** (must be typed document kinds in compact binary). JSON documents on DMA/WAL. `N` as a UTF-8 decimal string on the filter path. Flattening nested `M`/`L` into a parallel relational schema, or treating only top-level `M` keys as the SQL/Filter model. JSON parse to walk nested paths. Increment of a stored `f64` or tagged decimal (must `SystemFailure`, not coerce). Decimal ADD / a decimal library in the owner loop. SQL or wrap Get+Put ADD as the atomic `n = n+1` path. SQL or wrap Get+Put of the whole document as the atomic `SET path = literal` path. DataFusion eval on the write persist.
13. Third Raft/Paxos metadata service beside owner + WAL. Cores each running a private 3-node quorum with peer cores.
14. WAL LSN or device sequence as the OCC token (object version is owner-monotonic `u64`). Persist without reading SkipprDB object version. v1 any-node WAL writer plus a separate memory primary on the ACK path. Resurrecting a vacuumed key under `Expected::Version` (must be `KeyNotFound`, not a new version 1). RAM-only or host-file cluster map as authority after crash. HTTP/gRPC/sidecar **persist**. A second cluster log root for sessions versus objects versus cluster view. Blocking the owner thread on the device wait. Kernel `fsync` of page-cache buffered writes as durability (fsyncgate). LSM as the v1 OLTP store. Lazy-fill of a secondary after ACK (omit unpublished posting from the index WAL). A Commit record on the index/session WAL as a second decision log.
15. Native `u128` in packed `CoreCommand` or `MetadataRecord` (padding destroys the 64-byte / 32-byte lines). `From`/`Into` between `SlotIndex`, `DirectoryStart`, and `ObjectId`. `directory_start` from `object_id` lo. `slot_index` of `EncodedIdentity`. A public `siphash(domain, bytes)` for call sites.
16. DashMap or a mutex on the partition directory/map. Linked-list LRU. Per-write stop-the-world eviction. `malloc` per Put/evict. Admitting a first-fetch fill by evicting a hotter working-set victim. Storing Get-miss payloads in probation (ids only). Skipping Primary Read Version Check because an id is in probation. Evicting unpublished/pinned slots. Treating cache eviction as a WAL or page delete.
17. Mutating a published slot / seqlock / 128-byte record CAS.
18. `bytes::Bytes` (Arc buffers) inside the engine. A second payload slot or memcpy from the DMA buffer to publish a Put. Publishing a page-backed object as a linked list of non-adjacent pages, or bounce-buffering it into a contiguous image after DMA.
19. Process-wide single-thread requirement (partition owner is logical, not process-wide).
20. Dual datapath kept after DPDK cutover.
21. RDMA/RoCE, PTP/TrueTime, Redis RESP as v1 engine surface. SQL string on `CoreCommand`. SQL planner on the Put ACK path. Query-language strings on `SkipprEngine` / `Predicate` / `QuerySpec`. Leftover alias tokens (`#` / `:`) in engine paths or literals. `SortOp` OR. N `query()` calls as one Query / one resume token. Shipping the full item when `project` was set. A second DataFusion/Ballista stack beside this engine. DuckDB as SkipprDB SQL. Calling scatter/shuffle SQL a linearizable snapshot. A Query snapshot `commit_lsn` / `REPEATABLE READ` cursor. Engine `OFFSET` skip-N. Pinning the write primary to freeze a Query view. One Scan fragment per slot (16_384). `query()` with empty hash_key scattering to other owners. Treating unindexed UPDATE/DELETE as not v1 when the collected set fits the Transact ceiling. Unbounded `query()` in one call (must `limit` 1..=100). SkipprDB SQL over a lake catalog. A second SQL product sharing this planner, catalog, Ballista cluster, or ACK path. Federated JOIN of live KV with a lake as v1 ACK. A DataFusion SET type. Set-algebra SQL (`UNION` / `EXCEPT` / `INTERSECT` of `SS`/`NS`/`BS` columns) in v1. DocumentPath / Predicate indexing `SS`/`NS`/`BS` (`tags[0]` must be DF residual). A public SkipprDB Flight SQL port. JWT verify or tenant types in SkipprDB. Ballista on an unauthenticated fd. PartiQL. CDC / change streams in v1.
22. Tenant or namespace **types** inside the engine (callers **MUST** put tenancy in the **composite catalog name**, not in `hash_key`). Inferring `table_id` from `hash_key`. Get/Put/Delete/Increment/Query/Transact without `table_id`.
23. Record headers that are not 64 bytes, or commands that are not 64 bytes align 64. `last_op_id` only on Increment, or Put/Delete without `op_id`. Non-zero `op_id` without `session_id` (or the reverse). Treating `last_op_id` on the user object as the only multi-client retry authority. A forever `op_id → ACK` map with no TTL. Using session TTL as object expiry or as a queue. Treating a RAM session-cache miss as “op never committed” (must read durable session on the **session owner**).

## Cluster and memory

24. N < 3. N > 255 in v1. Packed owner that stores `core_index` without `host_index`.
25. Compile-time `cluster_key`. A rotate-cluster_key opcode. Env / wrap as `cluster_key` authority. A GUC / admin-SQL surface for impl knobs or this key. Destroying a healthy cluster to rekey SipHash. Treating `cluster_key` as data-at-rest encryption. Raw unauthenticated bytes on the partition ring.
26. Replica cache apply unless `incoming.version > local` (complete records). Replica serving Query while `applied_lsn < commit_lsn` without write-through.
27. More than one in-flight write per key.
28. Directory resize in v1. EMPTY in the middle of a live probe chain. `DIR_TOMBSTONE` as a lookup marker. A small probe cap (e.g. 32) that refuses insert while other buckets are empty. Directory sized at `quota / 128` so LIVE load at the RAM watermark is ~87%.
29. Arena overflow that does not fail closed.
30. Holding a raw slot pointer across `await` without pin. Chaining or sharing a `MetadataRecord` across two keys that collided on `object_id` (second insert **MUST** be `SystemFailure`).

## Product boundaries

31. Marking SkipprDB shipping because this spec exists.
32. A second SQL product or lake catalog sharing this planner, Ballista cluster, or ACK path, in the same change as this design spec.
33. Storing live product sockets in SkipprDB.
34. Documenting a product HTTP API, queue, memstore, Postgres wire, or a third-party SDK inside `specs/` as engine surface. Index names other than primary / secondary + sort key (a secondary whose hash key is the item pk is still a secondary). A **colocated secondary** type. Counting a sort key or sort-key component toward the five. An extra B-tree per sort-key component. Query `pk + sk2` without `sk1` on a `(sk1, sk2)` index. Leaving Query/indexes **open** after [indexes.md](./indexes.md). Treating SQL as wrap-only (it is native — [sql.md](./sql.md)). More than five secondaries. More than eight sort-key components. Copying the full item document onto a v1 secondary WAL (must be KEYS_ONLY postings). INCLUDE covering attributes on a **v1** index WAL (future consideration, not v1). A projection-type enum as engine surface. Serving secondary posting bytes as the document when `fetch_item` Isolated. Isolated on `fetch_item` `KeyNotFound` (must omit).
35. Queue opcodes on `CoreCommand`. SQL opcodes or SQL strings on `CoreCommand`.
36. Invoicing WAL or page replication factor. Metering `payload.len()` instead of layout occupancy. `getrusage` as vCPU. Mapping internal CacheFill bytes to customer egress.
37. Safety-disable env knobs, or env knobs for batch/pool/`isolcpus`/`SKIPPRDB_CORES` / cores-per-NUMA int or ratio. `ttl_default_ms` or `ttl_cap_ms` on the engine. Parsing the value for a TTL field name.
38. Branding this engine as shipping before [verify.md](./verify.md) is green.
39. Hard-coded Ryzen/EPYC NUMA counts. Kernel TCP **send completion** as ACK. Packing multiple owner processes onto one NUMA node as the default. Requiring equal NUMA counts or equal CPU ids across hosts. Treating `core_index` as the NUMA node id. Fail-closed on empty `/sys/devices/system/node`. Starting SkipprDB without the WAL + page devices (or files) it was given. Requiring specific disk partition names on the crate. Requiring SPDK when it is absent (must auto-tune fallback).

## Testing

51. Wall-clock `sleep` / unseeded RNG / `Instant::now` in the owner state machine as a correctness test. A second “test-only” Put/Commit implementation that the simulator passes while production diverges. Unseeded fuzz or live-cluster chaos as the WAL/Commit done gate. `#[ignore]` on a Required-tests scenario because it flakes. Adding a MUST without a Required-tests bullet or forbidden.md item in the same change.
52. Marking SkipprDB implemented without [verify.md](./verify.md) (seeded simulator + MUST↔test index).

## Discarded names (do not resurrect)

39. `EphemeralStore`, ApplyACK-as-ACK, CacheFillAck, `ConsistentRead`, CR=false stale Get. **Holder TTL** / write-holder lease timer.
40. Method A / Method B as the spec names (use **Primary Read Version Check** and **Primary Read Lease**).
41. 72-byte headers that embed tenant and namespace.
42. RF=5 / RF=7 as a v1 product knob.
43. Customer-facing NUMA / `isolcpus` knobs.
44. WAL/snapshots of cache RAM to **objects** as v1 **ACK** durability (async PITR archive is not ACK). Live Get/Query from S3. Wall-clock as-of in `restore_table`. Restore of an incomplete `pitr_seq`. ClusterConverge as one-table restore. `restore_table` as cluster flash. Per-owner LSN restore (skew). Re-evaluating `Predicate` on PITR replay. `PITR_MS` env knob.
45. 4 KiB or 16 KiB as a cache **size class** (4 KiB remains the page grain; packed classes stop at 2 KiB).
46. Directory `DIR_TOMBSTONE` lookup markers; a 32-step probe cap.
47. `last_op_id`-on-key as the sole durable retry map; immortal per-op index.
48. Blind Put revive of an expired object at `version + 1`.
49. Colocated secondary as a counted index type (the sort key is not an index). Independent extra trees for composite sort-key components.
50. Opaque `&[u8]` engine keys (must be `EngineKey`). Kernel TCP as the ACK path. Majority of N as WAL ACK. Walk-live as the **runtime** replica-set formula (initial `G = 1` placement only; then freeze).
