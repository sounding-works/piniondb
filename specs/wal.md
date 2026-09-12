# SkipprDB WAL and pages

Normative. Parent: [skipprdb.md](./skipprdb.md). Indexes: [indexes.md](./indexes.md). Cluster: [cluster.md](./cluster.md). Wire: [datapath.md](./datapath.md). SkipprDB durability is a **host-side write-ahead log**. The WAL is written **ahead of** the B-tree. ACK is WAL **majority of N** plus **in-memory publish**. B-tree **pages** flush with `O_DIRECT` later (ARIES **no-force**) onto the page device the process was given. **MUST NOT** `fsync` of kernel page-cache buffered writes as the durability story (fsyncgate). **MUST NOT** ACK on B-tree page persist.

## 1. Log sequence number (LSN)

Each partition (item owner, index owner, session owner) has a monotonic **`commit_lsn`**. A replica’s **`applied_lsn`** is the last log record applied into its DMA trees/leaves.

A **caught-up** replica **MUST** have `applied_lsn == commit_lsn` (as learned from the **WAL stream** or a heartbeat that piggybacks `commit_lsn`). **Reads catch up; writes pin.** Happy-path Get/Query/Scan/SQL **MUST** run on a non-primary after WALFill/WALPull ([write-read.md](./write-read.md) §3) and **MUST NOT** send a per-read version RPC. **MUST NOT** pin those reads to the write primary to skip catch-up. **Primary Read Version Check** remains for **gossip-only** `CacheFill` copies that did not apply this WAL. **MUST NOT** PRVC as the Query/Scan happy path.

**MUST NOT** look up a user key by scanning the WAL. Recovery **replays** the log into memory/trees, then serves. **MUST NOT** serve unpublished records ([§3](#3-unpublished-and-commit)).

## 2. WAL ACK is majority of N

WAL voters are **all Ready hosts**. **N** is odd. **Quorum Q** = `floor(N/2)+1`. **Write ACK** = **Q** **device persist** completions of current Ready **N**. Same formula as membership `G` ([cluster.md](./cluster.md)). **MUST NOT** a hardcoded replica factor of 3. **MUST NOT** a stored replica-set triple.

Each Ready host applies in a **locally** pinned process (`pins[h][slot % P_h]`). **MUST NOT** require the same `core_index` or NUMA count.

If fewer than `floor(N/2)+1` hosts can persist, the owner **MUST** return `Isolated`. **MUST NOT** ACK a minority of current **N**.

**MUST NOT** count two cores on one host as two voters.
**MUST NOT** a joint old∪new WAL quorum.

Truncate ([§9](#9-checkpoint-and-truncate)) uses `min(applied_lsn among Ready, checkpoint_lsn)`.

## 3. Unpublished and commit

Same discipline as unpublished DMA ([write-read.md](./write-read.md)): invisible until a **durable commit record**, then publish.

Every **user** mutation is **one Transact** ([engine.md](./engine.md) §2.2): one or more **item identities**, each a Put, Delete, or Patch (`PathOp`: Set / Remove / Increment / SetIfAbsent / ListAppend). Put / Delete / Increment of one key **is** Transact of 1. **MUST NOT** a second persist machine for multi-item. **`configure` backfill is not Transact** ([indexes.md](./indexes.md) §3.1): durable cursor + posting command records + WAL sync.

**Coordinator** = the participating **item** owner with the **lowest `SlotIndex`** (`slot_index` of that item’s primary hash key). One-item Put: that owner is the coordinator. Two items on the same owner: that owner is the coordinator.

**One decision log:** the **coordinator WAL**, persisted on majority of **N**. **MUST NOT** a Commit record on any other owner’s WAL. **MUST NOT** 2PC prepare/abort votes. **MUST NOT** a joint old∪new commit quorum.

```text
1. All participants append unpublished command records
   (every item owner in the Transact + that item’s same-owner secondaries;
    other index owners for those items; session owner if session_id ≠ 0)
   Majority of N per participating owner. Not in any Query tree. Not in the directory.
   Different-owner unpublished MUST name the coordinator (packed host+core) and op_id.
2. Coordinator persists a Commit record {op_id, commit_lsn} (majority of N).
   That record is the only commit marker. MUST NOT memory-only. MUST NOT Primary Read Version Check as the marker.
   MUST NOT copy Commit onto a participant WAL.
3. Every item-owner participant publishes DMA / applies trees (directory, version line, memory LSN)
   after learning that Commit (the coordinator publishes its own items without CommitLookup).
4. ACK
5. Index and session owners apply unpublished only after they **learn** that Commit ([§3.1](#31-cross-owner-resolve)).
```

Crash before step 2: recovery **abandons** unpublished for that `op_id` once the coordinator logs are readable and contain no Commit (deferred-free; drop pending postings). Crash after step 2: each item owner redo-publishes; index/session apply after CommitLookup; **MUST NOT** a second apply.

Query **MUST NOT** serve a posting or item whose `op_id` has no learned Commit. Illegal states: `Unpublished` vs `Committed` — not “maybe durable, undo later.”

If every participating owner is on the **same** host, unpublished + Commit **MAY** share one NVMe group commit (still two record kinds). Same-owner secondaries do not CommitLookup.

Unknown persist **on the coordinator**: **MUST NOT** guess. **MUST NOT** ACK. Resolve by reading the **coordinator** logs for this `op_id` / Commit (majority of N); then publish+ACK or abandon+`Isolated`.

v1 ceiling: **100 item identities** per Transact (`(table_id, EngineKey)`). Over ⇒ `CeilingExceeded { ceiling: 100 }` (caller **MUST** supply `LIMIT 100`). That is the page size of `query()` as well ([engine.md](./engine.md) `QuerySpec.limit`). Duplicate identity in one Transact ⇒ `SystemFailure`. Empty Transact ⇒ `SystemFailure`. **MUST NOT** an env knob. Planner rollthrough of non-transactional mutations is extra `transact` calls, each still ≤ 100 ([sql.md](./sql.md) §1.3).

### 3.1 Cross-owner resolve

A different-owner index, session, or **non-coordinator item owner** that holds unpublished for `op_id` **MUST NOT** apply into Query trees, the session ring, or a Get until it has a decision from the coordinator log:

```text
CommitLookup(coordinator, op_id)     # cluster opcode 0x12; read of the coordinator WAL
if Commit present: apply unpublished, then serve
if Commit absent and those logs are readable: abandon unpublished; MUST NOT serve
if unknown (Isolated, unread logs): return Isolated; MUST NOT serve or skip as absent
```

**MUST NOT** treat local unpublished as committed. **MUST NOT** treat local unpublished as aborted without a readable coordinator log.

The coordinator **MAY** WALFill a Commit notice to participants (unpin on send; **MUST NOT** client-ACK). That is **not** the decision. Recovery and Query **MUST** CommitLookup if unpublished remains.

**MUST NOT** skip persisting the unpublished posting until after ACK (that is lazy-fill). The posting bytes **MUST** be on the index/session WAL before ACK. Apply into trees is after the decision, not a second persist of the document.

Query that would include or skip a key with unpublished on this owner **MUST** CommitLookup that `op_id` before the result.

ACK **MUST** wait until every **item-owner** participant has published (step 3). **MUST NOT** ACK wait for index/session apply. Single-item Transact: the coordinator is that item owner — same as publish-before-ACK today.

## 4. Command logging and group commit

The log record **MUST** be **logical/command** form.

- **Put / Delete:** embed enough to redo without the prior item: `Expected` / `v_base`, write `Predicate` (if any), `op_id` / `session_id`, index delete/insert postings, and the **unpublished item image** — size-class slot **or** the full page-backed run (`layout_len` bytes, contiguous). **MUST NOT** a pointer-only Put that names pages not yet on disk.
- **Patch:** embed `Expected` / `v_base`, write `Predicate` (if any), `op_id` / `session_id`, index delete/insert postings, and the **PathOp list** (each `Set` / `SetIfAbsent` / `ListAppend` value is that node’s `Document` **fragment** only; `Increment` is path + i64; `Remove` is path). **MUST NOT** log the whole item after-image. Empty-path `Set` of the root **is** Put of that document (full image). Redo **applies** those PathOps onto the stored committed document (RAM, or reconstruct from pages + earlier WAL). Missing prior committed item ⇒ `SystemFailure` (cannot Patch air).

**MUST NOT** a second architecture of physiological page-redo as the v1 log. **MUST NOT** force B-tree page persist before ACK (that forks no-force). Redo after **Commit** publishes (Put: the logged image; Patch: apply PathOps then publish) and **MUST NOT** re-evaluate `Predicate`. Crash before Commit abandons unpublished (no re-eval).

Group-commit **MUST** accept those large records into one `O_DIRECT` / SPDK persist with other in-flight owner ops (auto-tuned batch under a fixed ceiling). **MUST NOT** an env knob for batch size. Redo after crash **MUST** reconstruct the run from the log, then publish; pages remain a later checkpoint.

Commit completion **MUST** re-enter the owner loop on a bounded ring. **MUST NOT** block the owner thread on the device wait.

## 5. All-or-nothing across owners

A Transact that touches **more than one owner** **MUST** run [§3](#3-unpublished-and-commit) in **parallel** on those owners (unpublished appends wait for `max` majority-of-N RTT, not the sum). ACK waits for the **coordinator Commit** and every **item-owner** publish. **MUST NOT** ACK if any participant failed unpublished quorum. **MUST NOT** ACK wait for index/session apply. Partial unpublished without coordinator Commit is abandoned after CommitLookup, not a second ACK barrier. Any item `Predicate` / `Expected` false ⇒ no Commit (`Conflict`).

On one host, several logical streams **MAY** share one NVMe group commit.

## 6. Hosts vote; cores own

`(host_index, core_index)` names the **write primary** (host + that host’s pinned **CPU id**). WAL voters are **all Ready hosts**. Each applies on its own pin. **MUST NOT** `(h2, same CPU id as h1)`.

Many cores **MUST NOT** each run a private 3-node quorum with peer cores. They **append** (per-core stream or multiplexed log). The device serialises; group commit batches.

Owner loops are **pinned**, NUMA-local DMA when the map exists, **logically single-threaded**. **One owner process per NUMA node** (or one process if the map is empty): pin one CPU; extra CPUs in the cpuset are helpers ([cluster.md](./cluster.md) §1.1). Several NUMA nodes ⇒ several partitions. Auto-tune assumes a dedicated box (owns the cpuset it was given). Shared launch **MAY** default a small cpuset. **MUST NOT** `SKIPPRDB_CORES` or cores-per-NUMA as a product knob.

## 7. ACK

```text
1. Build unpublished DMA (each item + same-owner trees; pending postings on other owners)
2. Parallel unpublished WAL persist — majority of N per participating owner
   (SPDK preferred; io_uring; kernel TCP only as autotuned fallback — [§11](#11-production-io))
3. Coordinator persists Commit (majority of N)
4. Apply/publish in-memory on every item-owner participant
5. ACK
6. Index/session owners apply unpublished after CommitLookup (or after an optional Commit WALFill notice)
7. O_DIRECT write dirty B-tree pages (checkpoint); MUST NOT wait here for ACK
```

**MUST NOT** ACK before step 4 on every **item-owner** participant. **MUST NOT** ACK before coordinator Commit persist (majority of N). After crash: coordinator / item owners replay WAL, abandon unpublished without Commit; others CommitLookup then apply or abandon (`Isolated` until coordinator logs are readable).

**MUST NOT** ACK on local send completion. Send completion of kernel TCP (or SPDK Tx) is **NEVER** the ACK path. ACK is **remote device persist** completion.

## 8. Eager apply, WALFill, WALPull

Replicas **MUST** apply WAL as it arrives (fair batch on the owner loop, same spirit as eviction cap 64). **MUST NOT** defer catchup or compaction to an unbounded background.

**Persist / ACK** is synchronous majority of **N**. Hosts that did not make the majority (slow or lost completion) are **not** on the ACK path; they **MUST** catch up:

- **WALFill** — push of log records. Unpin on local send completion; **MUST NOT** client-ACK on send. Get / Query / Scan / SQL **MUST** wait until a chosen **non-primary** replica has applied ([write-read.md](./write-read.md) §3).
- **WALPull** — if `applied_lsn < commit_lsn`, this node **MUST** pull missing log/pages, apply into **its** DMA (**write-through**), then serve. **MUST NOT** proxy the Query forever to another host as the only catchup.

Join: checkpoint + WAL tail into empty arena; **MUST NOT** serve until applied. **MUST NOT** treat WALFill send as a write quorum.

## 9. Checkpoint and truncate

Checkpoint is a **WAL record** (`checkpoint_lsn` monotonic), persisted majority of **N**. **MUST NOT** a host file as authority.

Owner loop, same **64**-candidate cap as eviction: `O_DIRECT` / SPDK dirty 4K pages on the **page device**, then append `Checkpoint` on the **WAL device**. How often is auto-tuned under a fixed ceiling (dirty pages / WAL bytes since last checkpoint). **MUST NOT** `CHECKPOINT_MS` or any env knob. **MUST NOT** buffered `write` + `fsync`. **MUST NOT** stop-the-world beyond that batch (hysteresis; several turns **MAY** pass before the log is truncatable).

Fuzzy ARIES: a page’s `recLSN` stays in the log until that page is on disk. Truncate WAL prefix only below `min(applied_lsn among Ready, checkpoint_lsn)`. **MUST NOT** truncate past unpublished records or an in-flight `op_id`.

Evict a leaf **only** if it is on disk at a checkpoint LSN **or** still in the in-memory read view. Miss while alive uses dirty memory, not a stale on-disk leaf without overlay.

Join: latest `Checkpoint` pages + WAL from `checkpoint_lsn`.

## 10. PITR (v1)

Per-table point-in-time restore is a **core engine op**. Cluster loss is a whole-cluster restore of WAL + pages — **MUST NOT** use that path to restore one table. **MUST NOT** use table restore to rebuild a dead cluster.

**As-of token** is a cluster-monotonic **`pitr_seq: u64`**, starting at **1**. **MUST NOT** wall-clock as-of in the engine. A wrap **MAY** map a customer timestamp to the last **complete** `pitr_seq` sealed at that time; that mapping is wrap-only.

### 10.1 Seal (consistent cut)

The **lowest Ready `host_index`** proposes `pitr_seq = last_complete + 1` (same tie-break as failover). How often is auto-tuned under a fixed ceiling (same spirit as checkpoint). **MUST NOT** `PITR_MS` or any env knob.

Every **distinct** `(host, core)` in `slot_owners` **MUST** append a **`PitrSeal { pitr_seq, commit_lsn }`** to **its** WAL and persist majority of **N**. That `commit_lsn` is this owner’s cut. **MUST NOT** seal on a minority of owners. If any packed owner cannot persist the seal ⇒ that `pitr_seq` is **not** complete (`Isolated`); **MUST NOT** restore it.

Seal **MUST NOT** wait on objects. User Put ACK **MUST NOT** wait on seal or archive.

### 10.2 Archive (async, not ACK)

After a seal is complete, each owner **MUST** PUT **one** object for that `(pitr_seq, owner)`:

```text
skipprdb-pitr/{pitr_seq}/h{host}-c{core}
```

Body = committed WAL records with `commit_lsn` in `(prev_seal, this_seal]` on that owner (concat / length-prefix, or one multipart **body**). **MUST NOT** a PUT per record. **MUST NOT** live read or ACK on S3 ([forbidden.md](./forbidden.md) §44). `cargo test` **MUST** fake this store.

An empty body is still a required object (proves the owner participated). **`pitr_seq` is complete** iff every packed owner’s object exists. Incomplete ⇒ not restorable.

Records for **all** `table_id`s share that object. Restore **filters**. Session rows and cluster-view records **MUST NOT** be required for table restore (leave them on disk).

### 10.3 Restore (deterministic)

```text
restore_table(table_id, pitr_seq)
```

1. `pitr_seq` **MUST** be complete. Else `Isolated` / `SystemFailure`. Unknown `table_id` ⇒ `SystemFailure`.
2. **Fence** `table_id`: in-flight and new Put/Delete/Increment/Transact/Query/SQL on that table ⇒ `Isolated` until step 6. At most **one** restore per `table_id`.
3. Every distinct packed owner **Clear**s live keys for that `table_id` only (item leaves + that table’s secondary postings). **MUST NOT** Clear other tables. **MUST NOT** Clear session rows or cluster view.
4. Each owner reads `skipprdb-pitr/{1..=pitr_seq}/h-c` (fake store in `cargo test`), and **replays committed records with this `table_id` in WAL LSN order**. Redo **MUST NOT** re-evaluate `Predicate` ([§4](#4-command-logging-and-group-commit)).
5. Same unpublished/Commit rule as live replay: apply postings only when the archived coordinator Commit is present. **MUST NOT** invent a covering copy.
6. Unfence. Subsequent Get is the restored committed state.

Two restorations of the same `(table_id, pitr_seq)` **MUST** yield the same keys and document bytes (bit-identical records). **MUST NOT** restore to a per-owner LSN (skew). **MUST NOT** Get/Query from objects on the user path (only this restore).

`pitr_seq = 0` is unrepresentable. Restoring to seq `1` with empty archives ⇒ empty table.

## 11. Kernel bypass and transport

SkipprDB **MUST** discover I/O and NIC capabilities at start and **auto-tune** the fastest path that actually works. **MUST NOT** `SKIPPRDB_REQUIRE_SPDK` or a transport env knob.

Preferred production path:

```text
owner DMA arena → SPDK / user-space NIC (zero-copy) → peer NIC → replica io_uring/SPDK persist
ACK ← remote device persist completion
```

If SPDK, the NIC, or registered buffers are missing, SkipprDB **MUST** fall back to the next best path it can prove (typically `io_uring` `O_DIRECT` on the local WAL/page devices, and **kernel TCP** only to carry replica log bytes). `cargo test` **MAY** fake the log. A laptop deploy is this fallback plus files if needed — **same** ACK (quorum **Q** of **N**). **MUST NOT** a RAM-only persist on a laptop.

RDMA **MAY** when hardware exists (still persist completion, not send completion). Page checkpoint I/O uses the **page device** the process was given; WAL uses the **WAL device**.

**ACK** is always **remote device persist** completion for majority of **N**. **MUST NOT** ACK on local send completion (SPDK Tx, TCP send, vsock write). Kernel TCP **MAY** carry bytes; kernel TCP **is never itself** the ACK.

## 12. Session row

The session ring layout stays in [layout.md](./layout.md) §7. Durability is WAL on **session owner** `hash(session_id)` (not slot-hash of the user key). A mutation with non-zero `session_id` **MUST** include that owner in the unpublished set. Coordinator **Commit** is the decision ([§3.1](#31-cross-owner-resolve)); the session owner **MUST NOT** persist its own Commit. RAM positive cache rules unchanged (miss **MUST** read durable session, never treat as new). Session unpublished without a learned Commit **MUST NOT** count as a ring hit.

## 13. Required tests

- Sticky owner does not move when `G` changes `live` only and the owner is still Ready
- JOIN without WALPull does not become Ready / vote
- Truncate after membership change uses Ready `applied_lsn`
- Index/session WAL has no Commit record after a successful Put / Transact
- Page-backed Put (`used > 2048`): WAL record contains the full run; crash before checkpoint redo-publishes from the log
- Page-backed ACK does not wait on B-tree page persist
- Pointer-only WAL for a page-backed object is unrepresentable
- Different-owner unpublished, no coordinator Commit, logs readable: abandon; Query does not serve
- Different-owner unpublished, coordinator Commit present: CommitLookup then apply; Query serves
- Coordinator Isolated: index Query with unpublished returns Isolated (does not skip as absent)
- Transact of two item owners: coordinator = lowest SlotIndex; one Commit on that WAL only
- Transact of 101 item identities ⇒ CeilingExceeded { ceiling: 100 }, not SystemFailure; of 100 ⇒ one Commit
- Crash after coordinator Commit, before the non-coordinator item owner publishes: redo publish, then ACK; Get of that key after ACK sees the write
- ACK does not wait for index/session apply; ACK does wait for every item-owner publish
- Replica apply on h2 uses h2’s pin, not the primary’s `core_index`
- Hosts with different NUMA counts still ACK majority of N
- ACK waits on remote persist completion, not TCP/SPDK send completion
- Missing SPDK: fallback transport still ACKs only after remote persist
- Laptop file WAL still ACKs only after quorum **Q** of **N**
- RAM-only persist on a laptop is unrepresentable
- `N=5` Put ACKs at 3 persist completions
- Write `Predicate` false: unpublished abandoned, no Commit
- Get / Query / SQL serve a non-primary after WALFill; Isolated if none can catch up
- `PitrSeal` missing on one packed owner ⇒ `pitr_seq` not complete; restore Isolated
- `restore_table` of a complete seq Clears only that `table_id`; other tables unchanged
- Two `restore_table` of the same `(table_id, pitr_seq)` are bit-identical
- Restore does not re-evaluate Predicate; does not ACK user Puts on S3
- Put during fence returns Isolated
- Wall-clock restore argument is unrepresentable
- ClusterConverge is not `restore_table`; `restore_table` does not flash hosts
