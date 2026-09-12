# SkipprDB datapath

Normative. Parent: [skipprdb.md](./skipprdb.md). Commands are independent of WAL record size and of size-class pages. The owner process is the WAL **writer** inside SkipprDB ([§6](#6-locked-hardware-notes)).

## 1. Owner loop

One pinned owner loop publishes those slots. That loop **is** one process pinned to one **CPU** ([cluster.md](./cluster.md) §1.1). The **mux** (if any) **MUST NOT** persist. Extra CPUs on the same NUMA node **MAY** be helpers; **MUST NOT** extra owner loops on that node.

Control frames **MUST NOT** be dropped. Shed data instead.

```text
loop:
  drain_control_ring()        # heartbeat, PREPARE, COMMIT, MAP_UPDATE, PrimaryReadVersionCheck
                              # WALFill, WALPull, CommitLookup, Checkpoint — first, cap 32 frames
  maybe_send_heartbeat()      # if due, even when the data ring is full
  drain_data_ring(fair_batch)
  harvest_send_completions()  # unpin; MUST NOT client-ACK here
  maybe_evict_to_watermark()  # bounded CLOCK/sample batch; MUST NOT a stop-the-world purge
  maybe_vacuum_expired()      # same 64-candidate cap; Clear expired LIVE; MUST NOT TTL-tombstone N+1
  sweep_deferred_free()       # return slots to the free list (no malloc)
```

Fair data batch: auto-tuned under a ceiling (v1 ceiling 64 ops per batch). Ingress quotas live at the proxy; excess **MUST NOT** enter the ring.

v1 I/O: pinned thread + bounded rings. Tokio **MAY** drive those rings before DPDK. Production WAL + page I/O **MUST** target SPDK first, then `io_uring` registered buffers ([wal.md](./wal.md) §11). **MUST NOT** RDMA/RoCE as a v1 product surface (RDMA **MAY** when hardware exists for replica persist). `cargo test` **MAY** use a fake log. **Send completion is NEVER the ACK path.**

## 2. `CoreCommand`

`#[repr(C, align(64))]`, exactly 64 bytes. Payload is **already** in `physical_slot` when the command is enqueued.

**MUST NOT** use native `u128` (16-byte alignment would pad this struct to 128 bytes and split the cache line). Identifiers are `[u8; 16]`.

```text
offset  size  field
0       2     partition_id: u16
2       1     op_code: u8
3       1     flags: u8            # bit 0 = Expected::MustNotExist
                                   # bit 1 = Expected::Version (else Blind if both 0)
                                   # bit 2 = write Predicate trailer present in unpublished image
                                   # bits 3–5 = ReturnValues (0 None, 1 AllOld, 2 UpdatedOld, 3 AllNew, 4 UpdatedNew)
                                   # bit 6 = ReturnOnCheckFail AllOld
                                   # bit 7 MUST be 0
4       2     table_id: u16        # index into StoreConfig.tables
6       2     pad0: u16            # MUST be 0
8       16    object_id: [u8; 16]  # packed `ObjectId` ([layout.md](./layout.md) §1.1); not SlotIndex
24      8     correlation_id: u64  # waiter key; proxy maps this to the client
32      4     physical_slot: u32   # size-class slot_index, or first page_index if class_id 7
36      4     layout_len: u32      # padded occupancy (class size or page_count×4096), NOT client payload.len()
40      8     expected_version: u64  # used iff flags bit 1; else ignored
48      16    op_id: [u8; 16]        # client operation id; zero = no durable dedupe
```

The proxy **MUST** complete waiters by `correlation_id`. The encoded **identity** (`table_id` + `EngineKey`) lives in the slot image ([layout.md](./layout.md) §1). **Put** payload is the compact `Document`. **Patch** unpublished DMA is the PathOp list (fragments), not the after-image ([wal.md](./wal.md) §4). Increment `delta` and optional `attr` live in the slot document. The `op_id` on the command **MUST** equal `last_op_id` written into the unpublished slot image. `session_id` is **not** on this 64-byte command; it is DMA’d in header `unpublished_session` ([layout.md](./layout.md)). Unknown `table_id` ⇒ `SystemFailure`.

Compile-time **MUST**: `size_of == 64`, `align_of == 64`, `offset_of(table_id) == 4`, `offset_of(object_id) == 8`, `offset_of(expected_version) == 40`, `offset_of(op_id) == 48`.

### `op_code`

| Code | Name |
|------|------|
| 0 | Get |
| 1 | Put |
| 2 | Delete |
| 3 | Increment |
| 4 | PrimaryReadVersionCheck |
| 5 | Query |

Unknown opcode ⇒ `SystemFailure`. Flags bits 0 and 1 set together ⇒ `SystemFailure`. Flags bit 2 set without a valid unpublished `Predicate` trailer ⇒ `SystemFailure`. Flags bits 3–5 not in `0..=4` ⇒ `SystemFailure`. `table_id` out of catalog ⇒ `SystemFailure`.

Query `QuerySpec` (`EngineKey.hash_key`, `sort_eq_prefix`, `SortOp`, optional `Predicate`, `start_after`, `limit`) lives in the unpublished slot image, same as Put payload. Routing uses item owner or index owner per [indexes.md](./indexes.md). Empty hash key = scan **this** partition’s tree for **this** `table_id`. Flags bit 2 on Query = post-filter trailer ([layout.md](./layout.md)). `limit` **MUST** be `1..=100`. **MUST NOT** a snapshot LSN in that image.

SQL strings, product JSON wires, query-language text, name/value alias maps, and queue **MUST NOT** appear on this bus. SkipprDB SQL is Ballista + DataFusion **off** this bus ([sql.md](./sql.md)). SkipprDB **MUST NOT** define queue opcodes. `Predicate` is compact binary in the unpublished image ([engine.md](./engine.md) §2.1), not a string field.

## 3. Internal cluster wire

Not a customer protocol. Little-endian. Magic `0x53 0x4B` (`S` `K`).

A closed opcode table and **two** CRC-32C checksums (TigerBeetle pattern: header checksum, then body checksum) are required so `layout_len` can be trusted **before** reading the payload, and the payload is checked in full.

```text
offset  size  field
0       2     magic: 0x53, 0x4B
2       1     opcode: u8
3       1     wire_flags: u8
4       2     partition_id: u16
6       2     reserved0: u16       # MUST be 0
8       8     G: u64               # map generation
16      16    object_id: [u8; 16]
32      8     correlation_id: u64
40      4     payload_crc32c: u32  # CRC-32C of bytes 64 .. 64+layout_len-1 (0 if layout_len=0)
44      12    reserved1: [u8; 12]  # MUST be 0
56      4     layout_len: u32      # payload bytes following the header
60      4     header_crc32c: u32   # CRC-32C of bytes 0–59 (includes payload_crc32c and layout_len)
64      …     payload              # whole body; CacheFill = unpadded record
```

Order (same as TigerBeetle `set_checksum_body` then `set_checksum`):

1. Fill header except both CRCs; set `layout_len`.
2. `payload_crc32c = CRC-32C(payload)` (empty payload ⇒ CRC of zero bytes).
3. `header_crc32c = CRC-32C(bytes 0–59)`.

Receive:

1. Read 64-byte header. Drop if magic or `header_crc32c` fails. **MUST NOT** wait for `layout_len` bytes until the header checksum passes (corrupt size must not stall the NIC).
2. Read `layout_len` bytes. Drop if `payload_crc32c` fails. **MUST NOT** apply, cache, or serve a bad body.
3. For CacheFill, also verify `record_crc32c` inside the record ([layout.md](./layout.md)).

**MUST NOT** a single CRC over header+body with no separate header checksum (cannot trust `layout_len` first). v1 checksum is **CRC-32C**, not Aegis-128L.

### Cluster `opcode`

Closed registry. **MUST NOT** send an unlisted code. **MUST NOT** reuse a deleted code.

| Code | Name | Payload |
|------|------|---------|
| 0x00 | CacheFill | unpadded record (`layout_len` bytes) |
| 0x01 | *(deleted)* | **MUST NOT** send. Former CacheFillAck. |
| 0x02 | Heartbeat | `host_index: u16` |
| 0x03 | PREPARE | `new_G: u64`, `digest: u64`, `live_count: u16`, `live: [u16; live_count]` |
| 0x04 | PREPARE_OK | empty (or same PREPARE fields echoed) |
| 0x05 | COMMIT | same as PREPARE |
| 0x06 | COMMIT_OK | empty |
| 0x07 | MAP_UPDATE | `live_count: u16`, `live: [u16; live_count]`, `slot_owners: [u16; 16384]` |
| 0x08 | JOIN | empty; learner receives MAP_UPDATE |
| 0x09 | Invalidate | `version: u64` (optimistic gossip only; **MUST NOT** a proof) |
| 0x0A | PrimaryReadVersionCheck | empty (`object_id` in header) |
| 0x0B | PrimaryReadVersionReply | `version: u64` (`0` + bit 1 = absent; bit 2 = expired, do not serve) |
| 0x0C | GetMap | empty |
| 0x0D | REJECT | same payload as MAP_UPDATE (`G` in header is the current map) |
| 0x0E | PREPARE_REJECT | empty |
| 0x0F | PrimaryReadLeaseGrant | `version: u64`, `duration_ms: u16` (optional path; `G` is the header field) |
| 0x10 | WALFill | log records (`layout_len` bytes). Optimistic push: unpin on **local** send completion. **MUST NOT** client-ACK on send. **MUST NOT** a write quorum. **MAY** carry a Commit notice to participants; that is not the decision log. |
| 0x11 | WALPull | `from_lsn: u64`. Receiver **MUST** WALFill the missing range (or fail closed). **MUST NOT** proxy Query forever as the only catchup. |
| 0x12 | CommitLookup | `op_id: [u8; 16]`. Sent to the **coordinator** (lowest item-owner `SlotIndex` for that `op_id`). Reply: Commit present (`commit_lsn`) or absent (coordinator logs readable) or Isolated. **MUST NOT** persist a Commit on the requester’s WAL. |
| 0x13 | PitrSeal | `pitr_seq: u64`, `commit_lsn: u64`. Owner-local WAL record; majority of **N**. **MUST NOT** user-Put ACK. |
| 0x14 | PitrRestore | `table_id: u16`, `pitr_seq: u64`. Fence + Clear + replay ([wal.md](./wal.md) §10). |

Unknown or deleted cluster opcode ⇒ drop (do not enter owner data path).

There is **no** ApplyACK opcode and **no** CacheFillAck. Cache copies are **optimistic gossip**: send `CacheFill`, unpin on **local** send completion, do not wait for a peer. Client ACK remains unpublished (majority of **N**) + coordinator **Commit** + every item-owner metadata publish ([wal.md](./wal.md) §3). **MUST NOT** a quorum of gossip copies before ACK. **MUST NOT** ACK wait for index/session CommitLookup. ACK **MUST** wait for every item-owner publish. **WALFill** is the same send discipline as `CacheFill` for **log** bytes; it is **not** CacheFill and **not** write quorum. **Send completion is NEVER the ACK path.**

`wire_flags`:

| Bit | Meaning |
|-----|---------|
| 0 | CacheFill image is `TOMBSTONE` |
| 1 | PrimaryReadVersionReply: object absent (`version` payload MUST be 0) |
| 2 | PrimaryReadVersionReply: expired (`version` is the committed version; **MUST NOT** serve) |
| 3–7 | MUST be 0 |

PREPARE/COMMIT payload (opcodes 0x03 and 0x05):

```text
new_G: u64
digest: u64
live_count: u16
live: [u16; live_count]            # sorted host_index
```

**MUST** drop frames with bad magic or bad header/payload CRC before the owner loop sees them.

## 4. Proxy fill (transfer, zero-copy)

The NIC/proxy **MUST** DMA (or a single fill) into a slot in the **partition owner’s NUMA arena** — hash key → owner → that arena. **MUST NOT** DMA into a different host’s arena and copy across.

```text
1. Authenticate (MUST NOT reach here otherwise)
2. `slot_index(HashKey(hash_key))`; `object_id(EncodedIdentity)`; resolve owner (host, core)
3. If G stale: MAP_UPDATE path
4. Alloc one size-class slot, or one contiguous page run, from that owner's arena
5. DMA / fill payload into that slot or run (unpublished; not in the directory)
6. Enqueue CoreCommand.physical_slot = slot_index or first page_index;
   layout_len = class size or page_count×4096
7. Wait correlation_id completion (after replica-set Commit + publish)
8. Get copy-out at the edge: pin until local send completion
   (DPDK: TX DMA from the same slot; MUST NOT a second payload buffer)
```

The owner **MUST** transfer that slot or run as the unpublished image after validating occupancy, full key, and `record_crc32c`. **MUST NOT** allocate a second slot or run for the same write. **MUST NOT** memcpy payload owner-side to publish. **MUST NOT** assemble a page-backed object from non-adjacent pages.

If OCC or unpublished/Commit persist fails: the slot was never published; deferred-free it. Readers **MUST NOT** have observed it.

Get: pin the **published** slot or whole page run; copy-out or TX DMA from the contiguous image; unpin. **MUST NOT** pull the value through the owner L1 to decide OCC (header on the same tick is allowed).

The WAL **writer** **MUST** live in the **partition owner process**. Persist copies a command-log record (enough to redo) into registered 4K buffers. That persist is the durability hop, not a second SkipprDB image and not DMA into another pager.

## 5. DPDK sequencing

DPDK is the required **production NIC** path.

**MUST NOT** land DPDK in the first implementation cut. Order:

1. Rings + pinned thread (Tokio driver allowed) + deterministic tests.
2. First deploy + engine E2E green.
3. Hard-cutover the proxy/NIC path to DPDK PMD. **MUST NOT** keep a second architecture.

CPU meters **MUST** count work **inside** the loop. **MUST NEVER** use `getrusage` / process CPU% as the product vCPU meter: a PMD thread spins at 100%.

**MUST NOT** ship `bytes::Bytes`, kernel TCP as the ACK path, or copies a PMD cannot keep. Kernel TCP is **NEVER** the ACK path.

`isolcpus` / customer NUMA knobs are **not** engine v1 product knobs.

## 6. Locked hardware notes

**Command vs payload.** The 64-byte command never carries the blob. Implementations that pull payload through the command cache line have failed the spec.

**DMA grains.** Size classes and 4 KiB pages are independent of WAL record shape. The 4 KiB grain is the OS page and the **4Kn** NVMe sector ([layout.md](./layout.md) §3.1). WAL and B-tree checkpoint I/O **MUST** be 4K-aligned `O_DIRECT` / SPDK. **MUST NOT** `fsync` of kernel page-cache buffered writes. **MUST NOT** retune records to 8 KiB because a NIC likes that size.

**WAL inside SkipprDB.** SkipprDB is the database. The WAL is how it durably replicates: command log, majority of **N**, unpublished then **Commit**, group commit, then in-memory publish. B-tree pages are a checkpoint (ARIES no-force) on the page device. **Send completion is NEVER the ACK path.**

| Rule | v1 |
|------|----|
| Writer | **WAL in the owner process.** One membership log plus per-owner streams (or multiplexed on the device). **MUST NOT** open a new cluster connection per persist. |
| Persist path | Owner builds a command-log record and group-commits. **MUST NOT** HTTP, gRPC, or another Skippr binary between owner and the device. |
| One persist set | One Transact = unpublished on every item owner (primary + same-owner secondaries), other index owners, session owner; then **only** coordinator **Commit**. Other owners CommitLookup ([wal.md](./wal.md) §3.1). Cluster-view `G` is a **separate** membership-WAL persist on view-change ([cluster.md](./cluster.md)). |
| Durability hop | Command record → majority of N (SPDK preferred; io_uring; kernel TCP only as autotuned byte transport). ACK is **remote persist completion**. **MUST NOT** ACK on page persist. **MUST NOT** ACK on send completion. |
| Owner loop | Persist completion **MUST** re-enter the owner loop on a bounded ring (same as other control). **MUST NOT** block the owner thread on the device wait (heartbeats and PREPARE would stall). |
| Same fate | If persist cannot complete, SkipprDB **MUST NOT** ACK. Cache eviction is not a WAL delete. |
| Hosts vs cores | Membership quorum and WAL ACK are Ready hosts (majority of N). Cores are pinned owners (`core_index` = CPU id). Replica apply uses each host’s own pin — **MUST NOT** the same CPU id on h2. |

**Locality.** SkipprDB wants DMA bytes near the owner. WAL wants **host** replicas (same NVMe/power domain is one voter). **MUST NOT** merge owner + WAL device + gossip cache into three ACK barriers.

Do this:

1. Persist on the owner with registered 4K buffers. `cargo test` MAY fake the log.
2. WAL + page devices (or files) the process was given **MUST** be bound before start. Missing device ⇒ fail closed.
3. SkipprDB reads NUMA (or one process / lowest CPU if the map is empty), pins owner loops, auto-tunes as if it owns the cpuset. **MUST NOT** operator core counts. **MUST NOT** require equal NUMA counts.
4. Product wrap → host SkipprDB over vsock (or faster local IPC SkipprDB picks). **MUST NOT** kernel TCP ACK.

Correctness **MUST NOT** depend on NUMA pin or gossip copies. **MUST NOT** customer-facing NUMA / socket knobs.

## 7. Endian and architecture

Little-endian throughout engine records and the internal wire. **MUST NOT** a v1 multi-arch cluster.
