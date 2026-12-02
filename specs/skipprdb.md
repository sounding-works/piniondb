# SkipprDB (normative)

SkipprDB is a strongly consistent partitioned key-value database with native SQL. Durability is a **host-side WAL** (command log, majority of Ready hosts **N**, SPDK preferred) plus a **B-tree of 4K DMA pages** on a page device (ARIES no-force: ACK does not wait on page persist). The in-memory metadata and slot plane is the **read view**, not a weaker consistency mode. **Send completion is NEVER the ACK path.** ACK waits on remote device persist.

**Status:** design. Not shipping.

Working title **PinionDB**. Crate name **`skipprdb`**. License: **PolyForm Shield 1.0.0** (copyright Paul Hudson; Sounding Works Ltd has sole commercial exploitation rights). One crate, one owner state machine, one ACK contract ([cluster.md](./cluster.md) §1.1, [verify.md](./verify.md)). Every KV op takes **`table_id`**. Languages are KV (`SkipprEngine`) and native SQL ([sql.md](./sql.md)). The engine **MUST NOT** know tenant, namespace, or product-queue types.

An implementation that satisfies every MUST in the chapters below **and** is green under [verify.md](./verify.md) is a SkipprDB. Code without a deterministic test for a MUST is not SkipprDB.

## Implementable chapters

| File | Contents |
|------|----------|
| [guarantees.md](./guarantees.md) | Strong consistency, write ACK, cache miss |
| [engine.md](./engine.md) | `SkipprEngine`, errors, `Expected`, `configure` |
| [layout.md](./layout.md) | 64-byte record header, size classes, session ring, arena, durable keys |
| [wal.md](./wal.md) | WAL, replica-set ACK, unpublished + Commit, WALFill/WALPull, checkpoint, PITR |
| [indexes.md](./indexes.md) | Primary + ≤5 secondaries; hash key + optional composite sort key (prefix Query) |
| [sql.md](./sql.md) | Native SQL: DataFusion on owners, Ballista for scatter/shuffle |
| [write-read.md](./write-read.md) | Write, read, **Primary Read Version Check**, optional **Primary Read Lease**, retry |
| [cluster.md](./cluster.md) | Host SkipprDB (NUMA pin), slot map, packed `(host_index, core_index)`, view-change |
| [datapath.md](./datapath.md) | `CoreCommand`, internal wire, owner loop, DPDK / SPDK sequencing |
| [metering.md](./metering.md) | Engine counters; layout bytes not `payload.len()` |
| [forbidden.md](./forbidden.md) | Closed MUST NOT list |
| [verify.md](./verify.md) | Deterministic simulator, TDD order, fuzz-in-sim, MUST↔test index |

## Crate and deploy

**One binary, one ACK.** Simulator, laptop, and production metal run the **same** owner code. I/O is injected (`Log` / `Net` / `Alloc`). `cargo test` **MUST** use the fake log. Production auto-tunes SPDK preferred, then io_uring / kernel TCP for replica bytes ([wal.md](./wal.md) §11). Live SPDK / DPDK / metal **MUST NOT** be the correctness gate ([verify.md](./verify.md)).

**N** is odd. Write ACK is **quorum Q** = `floor(N/2)+1` of Ready **N**. Simulator, laptop, and production metal run the **same** owner code and the **same Q**. Multiple processes (or files) constituting that **N** is a SkipprDB; a typical laptop fixture is three files — that is an example, **not** an engine constant. A single process that ACKs without quorum persist is **not**. **MUST NOT** N=1 ACK. **MUST NOT** a hardcoded replica factor of 3. **MUST NOT** a RAM ACK / “laptop profile” persist fork.

The engine takes WAL + page devices (or files) it was given; missing ⇒ fail closed. Arena is `mmap` / HugePages — prefer HugePages; fallback anonymous `mmap`; **MUST NOT** `malloc` per Put.

### License

PinionDB is licensed under **PolyForm Shield 1.0.0**. Copyright Paul Hudson. Sounding Works Ltd has the sole right to commercially exploit this software.

## Three tiers

```text
client → SkipprDB proxy / Ballista
                    │
                    ▼  64-byte CoreCommand (payload already in a slot)
           ┌────────┴────────┐
           ▼                 ▼
    [1] metadata        [2] 4K DMA leaves
    version + LSN       HugePages + B-trees
           │
           ▼
    [3] WAL             majority of N; SPDK preferred; ACK = remote persist
           │            B-tree page O_DIRECT later (no-force)
           ▼
    object archive      PITR archive per `(pitr_seq, owner)`; restore_table replays; not ACK
```

`CacheFill` gossip is **not** the write ACK. **Reads catch up; writes pin.** Get / `query()` / SQL fragments **MUST** pick a non-primary Ready host, wait WALFill/WALPull until caught up, then serve — **MUST NOT** pin to the write primary to skip catch-up, **MUST NOT** gossip, **MUST NOT** PRVC on that path. Gossip-only copies still use **Primary Read Version Check** (point Get only). **MUST NOT** invent an “ephemeral” ACK path. **MUST NOT** wait for cache copies before ACK.

## Principles (priority)

1. One engine. Strong consistency. **Deterministically testable** ([verify.md](./verify.md)): same owner code in a seeded simulator; **MUST NOT** a second correctness model. SkipprDB **is** the database. Durable serialisation is the **WAL** (command log, quorum of **N**). Item owners publish DMA before ACK. Different-owner secondaries and the session owner join the unpublished set; the **coordinator WAL** is the only Commit log ([wal.md](./wal.md) §3). Coordinator = lowest `SlotIndex` among item owners in the Transact (one-item Put: that owner). In-memory PREPARE fences the old owner; **G** is durable in the cluster log, not a host file. Scale-out is **more partitions** (more pinned cores). **Cores own; hosts vote.** Membership `G` and WAL ACK are quorum **Q** = `floor(N/2)+1` of Ready **N** (**N** odd). **MUST NOT** a hardcoded replica factor of 3. **MUST NOT** a stored replica-set triple.
2. Write ACK is unpublished persist (majority of **N**) + **coordinator Commit** + every item-owner publish. **MUST NOT** wait on B-tree page persist. **MUST NOT** write-behind. **MUST NOT** ACK on a replica copy or local send completion (kernel TCP send, SPDK Tx, vsock). ACK waits on **remote device persist**. Kernel TCP **MAY** carry replica bytes as an autotuned fallback.
3. RAM is the live read view. The WAL is the durable source of truth. Pages are a checkpoint. NIC DMA is into SkipprDB arenas. **Reads catch up; writes pin.** Get / Query / SQL **MUST NOT** pin the write primary to skip WALFill.
4. SkipprDB keys are **`EngineKey`**: `hash_key` plus optional `sort_key` tuple (`0..=8` components), plus **`table_id`** on every op. **MUST NOT** an opaque `&[u8]` key. Item **value** on `put` / `Mutation::Put` / `PathOp::Set` is **`Document`** (compact typed document; **MUST NOT** `put(&[u8])`). Store `N` is a tagged tower (`i64` | `f64` | decimal) for Filter/SQL compare; **Increment is `i64` only** (missing ⇒ create `i64`; `f64`/decimal ⇒ `SystemFailure`, no coerce). Write `Predicate`, Query `filter`, SQL `WHERE` pushdown, and Increment share one path walk. SQL `WHERE` **MUST** push key bounds to `SortOp` and closed-AST conjuncts to `Predicate` ([sql.md](./sql.md) §1.1). Membership / `size` on `SS`/`NS`/`BS` **MUST** push; `tags[0]` is DF residual. **MUST NOT** embed tenant or namespace **types** in the engine. **MUST NOT** infer `table_id` from `hash_key`.
5. Object version is an owner-monotonic `u64`. **Clients MAY write Blind**; the owner supplies `v_base`. Write document conditions are engine `Predicate` on the same unpublished persist as `Expected` — **MUST NOT** wrap-only Get-then-Put. Path `SET` / `REMOVE` are owner-loop `PathOp`s on that same persist; Patch WAL is those PathOps, **not** the after-image. Every **user** mutation is a **Transact** (one key or many, ceiling **100** identities; over ⇒ `CeilingExceeded`, supply `LIMIT 100`). **`configure` backfill is not Transact.** Standalone multi-row SQL uses `query()` pages of that size then one Transact per page. Every mutation carries `op_id` and `session_id`; durable multi-client retry is a **session ring** (32 ops, 24h) on **session owner** unpublished, decided by **coordinator Commit** ([wal.md](./wal.md) §3.1), not `last_op_id` alone.
6. Command, packed cache class, and 4K page grain are independent. **MUST NOT** a universal 8 KiB chunk.
7. Packed slot owner is **`(host_index, core_index)`**, both fields. `core_index` is the pinned **CPU id** on that host, not the NUMA node id. One owner process per NUMA node (or one process / lowest CPU if the map is empty). Replica voters are **hosts**; each replica uses its own pin. **MUST NOT** require equal NUMA counts. **MUST NOT** operator cores-per-NUMA. The crate binds the WAL + page devices (or files) it was given. Arena prefers HugePages; fallback anonymous `mmap`; **MUST NOT** `malloc` per Put.
8. Unauthenticated bytes **MUST NOT** enter the partition ring.
9. Packed structs: `[u8; 16]` not native `u128`. Primary + **≤5** secondaries; every index has a hash key and optional **sort key** (composite tuple allowed, one tree, prefix Query; does not count) ([indexes.md](./indexes.md)). **SQL** is native ([sql.md](./sql.md)): DataFusion residual on the **caught-up non-primary** fragment, Ballista for scatter/shuffle; SQL mutations **collect identities then Transact** ([sql.md](./sql.md) §1.3); **MUST NOT** a planner on write ACK.

When two designs both keep ACK fail-closed, lock the **simpler atomic deterministic** one. **MUST NOT** a stored replica-set triple beside **N**, joint old∪new quorum, or a degraded minority ACK.

## Non-goals (this spec)

- Engine implementation, SPDK PMD, DPDK PMD, or the crate binary in this change. The verification *strategy* is this spec ([verify.md](./verify.md)); the crate and `verify-index.yaml` land with the implementation.
- Product HTTP APIs, queues, or a second SQL product over a lake format.
- PartiQL. CDC in v1 (future CDC is SkipprDB core).
- LSM as the OLTP store. Kernel `fsync` of page cache as durability. Local send completion as ACK. Requiring SPDK when it is absent.

## Locked constants (v1)

| Constant | Value | Where |
|----------|-------|--------|
| Slots | 16_384 routing map (`slot_owners`); Scan grain = distinct `(host, core)`, not 16_384 fragments | [cluster.md](./cluster.md), [sql.md](./sql.md) §1.2 |
| PITR | Cluster `pitr_seq`; seal every packed owner; one object per `(seq, owner)`; `restore_table(table_id, pitr_seq)` Clear+replay; not ACK | [wal.md](./wal.md) §10 |
| Hash helpers | `slot_index(HashKey)` / `directory_start(EncodedIdentity)` / `object_id(EncodedIdentity)` — distinct types, no `From` | [layout.md](./layout.md) §1.1 |
| EngineKey | `table_id` + `hash_key` + `sort_key[0..=8]`; length-prefixed encoding | [layout.md](./layout.md) §1 |
| Document value | `Document` on Put (compact typed document; no `put(&[u8])`); DMA/WAL is that encoding, not JSON | [layout.md](./layout.md) §2.1, [engine.md](./engine.md) |
| Nesting depth | **≤32** (`M`/`L` + DocumentPath steps) | [layout.md](./layout.md) §2.1 |
| Write Predicate | closed AST; ≤32 nodes; And/Or fan-out ≤8; In ≤32; unpublished trailer | [engine.md](./engine.md) §2.1 |
| Transact / Query page | Ceiling **100** item identities / matching rows; `CeilingExceeded` + `LIMIT 100`; PathOp SET/REMOVE/Increment/SetIfAbsent/ListAppend. **Backfill is not this ceiling.** | [wal.md](./wal.md) §3, [engine.md](./engine.md) §2.2 |
| QuerySpec | `EngineKey` + `SortOp` + `filter` + `project` + `forward` + `start_after` + `limit` 1..=100 + `fetch_item`; per-item isolation; KEYS_ONLY postings | [engine.md](./engine.md) |
| Item used bytes | **1_048_576**; callers MAY be stricter | [layout.md](./layout.md) §1 |
| Secondaries | **≤5**; add ⇒ automatic idempotent backfill (durable cursor + posting WAL + sync; **not** Transact); Query Isolated until complete | [indexes.md](./indexes.md) §3.1 |
| Sort-key components | **≤8** per index | [indexes.md](./indexes.md) |
| Cache copies (gossip) | 3 hosts best-effort | cluster — not write ACK |
| N / ACK quorum | **N** odd; **Q** = `floor(N/2)+1`; **MUST NOT** RF=3; **MUST NOT** N=1 ACK | [cluster.md](./cluster.md), [wal.md](./wal.md) §2 |
| Host index in packed owner | 1..=255 | cluster |
| Cache size classes | 128, 256, 512, 1 KiB, 2 KiB (`n × 64`) | [layout.md](./layout.md) |
| Cache / B-tree page | **4096 B** `O_DIRECT` | layout §3.1, [wal.md](./wal.md) |
| Directory | `next_pow2(2 × quota / 128)` buckets; SIMD 8-wide; backshift on evict | layout §4 |
| Write session | ring **32**; sliding TTL **24h**; RAM positive cache **4096**; session owner in unpublished set | layout §7, wal §12 |
| ACK path | majority of N + coordinator Commit + every item-owner publish; remote persist, never send completion; SPDK preferred, autotuned fallback | [wal.md](./wal.md) §7, §11 |
| Record header | **64 B** (one cache line) | layout |
| Command | **64 B**, align 64 | [datapath.md](./datapath.md) |
| Metadata line | **32 B**, align 8 | layout |
| 128-bit ids in packed structs | `[u8; 16]` | layout / datapath |
| MAP_UPDATE hops | 3 | cluster |
| In-flight writes | 4096 table | write-read |
| Get-miss probation | 4096 ids, no payload | layout §8.1 |
| Control drain cap | 32 | datapath |
| Primary Read Lease ceiling (optional) | 50 ms | write-read |
| Primary Read Lease fence wait (optional, failover) | 2 × ceiling | write-read |
| Wire magic | `0x53 0x4B` | datapath |
| Wire header CRC | CRC-32C of bytes 0–59 | datapath |
| Wire payload CRC | CRC-32C of the whole body | datapath |
| Record CRC | CRC-32C of used record | layout |
| Endian | little | layout / datapath |
| Hash | SipHash-2-4, keyed; `cluster_key` create-if-absent on cluster-view WAL; internal | [layout.md](./layout.md) §1 |
