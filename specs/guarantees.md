# SkipprDB guarantees

Normative. Parent: [skipprdb.md](./skipprdb.md). WAL: [wal.md](./wal.md). Indexes: [indexes.md](./indexes.md).

An implementation that weakens any MUST in this file is not SkipprDB.

## 1. Strict serialisation and strong consistency

SkipprDB is **strictly serialised** on each object. Durable serialisation is the **WAL**: each item owner stamps an unpublished DMA image, all participants append unpublished command records (majority of **N**), the **coordinator** persists a **Commit** `{op_id, commit_lsn}`, then every item-owner participant publishes metadata. The chosen cluster map uses the same unpublished/Commit pattern on generation `G` (membership WAL, not a host file). Persist is all-or-nothing. That is a logical compare-and-set on owner-monotonic `u64` version (and on `G` for the map), not a CPU `CMPXCHG`. A stale owner whose heartbeat fence failed **MUST** lose that persist if another owner already committed `v_base + 1`.

SkipprDB **is** the database. Durability is host-side WAL + B-tree of 4K DMA pages ([wal.md](./wal.md)). The **partition owner process** is the v1 WAL writer **and** the memory-metadata primary for that slot. **MUST NOT** in v1 split “any node persists WAL, then hops to a different memory primary to ACK.” **MUST NOT** RPC another Skippr process to persist. ACK already requires metadata publish. Putting those on two hosts adds a round-trip and a second failure domain without more write safety. Scale-out is **more partitions** (more pinned cores). **Cores own; hosts vote.** Membership `G` and WAL ACK are majority of **N**. **MUST NOT** a stored replica-set triple. Send completion is **NEVER** the ACK path.

On partition, **MUST** fail closed. **MUST NOT** serve a read or write whose version authority is unreachable.

**MUST NOT** offer eventual consistency. **MUST NOT** expose `ConsistentRead`, stale-ok, bounded-staleness, or any flag that lets a client opt into a weaker read.

If the partition primary is unreachable, Get/Put/Delete/Increment/Transact/Query **MUST** return `Isolated` or `SystemFailure`. **MUST NOT** return a cached value the node cannot prove is the committed version.

The engine is **deterministically testable**: given the same commands, versions, WAL outcomes, and **injected primary clock**, two correct implementations **MUST** agree on published versions, values, and live-vs-expired. Clocks are **not** in the safety argument for writes. Expiry live-vs-dead **MUST** follow the partition primary’s clock via Primary Read Version Check (or a lease whose duration the primary already shortened), except a **caught-up WAL replica** (`applied_lsn == commit_lsn`) which already applied that primary’s stream.

## 2. Isolation

- Apparent multi-writer at fronts or proxies **MUST** collapse to the partition primary (item owner, index owner, or session owner as named in [indexes.md](./indexes.md) / [wal.md](./wal.md)).
- A successful Get **MUST** return the value of the latest successful Put/Delete/Increment that linearization has committed (tombstone ⇒ `KeyNotFound`).
- A Query/Scan/SQL row **MUST** be that same per-item guarantee **as of serve time** on the caught-up replica. Later pages **MAY** see later Commits. **MUST NOT** a cursor snapshot LSN.
- Concurrent Puts with conflicting `Expected` or write `Predicate` **MUST** yield at most one success; losers **MUST** see `Conflict`.
- **MUST NOT** last-write-wins by wall clock.
- **MUST NOT** serve a read from payload bytes without a version proof ([write-read.md](./write-read.md)): **caught-up WAL replica** (`applied_lsn` from the stream) **or** **Primary Read Version Check**, optional **Primary Read Lease**. Gossip `CacheFill` alone is not a proof.

Cross-object atomicity is **one Transact**: parallel unpublished on every participating item owner (plus different-owner secondaries and the session owner), then **coordinator Commit** as the **only** decision log ([wal.md](./wal.md) §3). Coordinator = lowest `SlotIndex` among item owners. Same-owner items (two sort keys on one pk hash) still count as distinct identities toward the ceiling of 100. Other owners apply after CommitLookup. ACK waits for every **item-owner** publish; **MUST NOT** wait for index/session apply. **MUST NOT** a weaker multi-key ACK in a wrap.

## 3. Write ACK

A write **MUST NOT** ACK until every participating owner has persisted unpublished records (majority of **N**), the **coordinator replica set** has persisted **Commit**, **and** every **item-owner** participant has published metadata. **MUST NOT** wait for index/session apply.

ACK latency is WAL group-commit time on **first** apply. Sub-millisecond **MUST** be cache-hit Get, OCC `Conflict`, or **idempotent replay** (`last_op_id` on the object, or a **positive** RAM session-ring hit). Replay **MUST NOT** skip durable session on a RAM session miss.

**MUST NOT** write-behind. **MUST NOT** ACK-before-durable. **MUST NOT** ACK on B-tree page persist. **MUST NOT** ACK on **kernel TCP**. Kernel TCP is **NEVER** the ACK path. **MUST NOT** treat a local slot fill, a replica copy, a network send completion, a **WALFill**, an **ApplyACK**, or a **CacheFillAck** as durability or as the client ACK.

On unpublished abort or missing Commit: **MUST** free the unpublished slot and **MUST NOT** publish metadata. Readers **MUST NOT** have observed the write.

## 4. Cache, not a second store

The metadata line and HugePages slots are the **live read view**. Durable source of truth is the **WAL**. B-tree pages are a checkpoint ([wal.md](./wal.md)).

- Restart: RAM empty. Replay WAL (and checkpoint), then serve. A new primary **MUST** reach `applied_lsn` for a key’s owner before accepting writes for that key.
- WAL **replicas** of `(host, core)` on the replica set **MUST** eager-apply. A replica with `applied_lsn == commit_lsn` **MAY** serve Get/Query without a per-read version RPC. Behind: **WALPull**, then serve.
- Extra **gossip** copies **MAY** exist (`CacheFill`, v1 tries three hosts for locality). Those copies **MUST** use **Primary Read Version Check** (or a valid **Primary Read Lease**). If this node does not have a proven copy, it **MUST** ask another node, pull WAL/pages (**write-through**), or forward to the owner. **MUST NOT** fail the request solely because a local cache slot is empty.
- Gossip copies **MUST NOT** be treated as a write quorum. **MUST NOT** wait for a CacheFillAck or any cache-copy majority before ACK. Losing a gossip copy **MUST NOT** lose a write that already committed in the WAL.

**MUST NOT** name or implement an “ephemeral” consistency profile.

## 5. Developer mental model

1. A successful call happened once at the engine. Retry of the **same** non-zero `op_id` on the **same** `session_id` **MUST** ACK without a second apply while that op is still in the session ring and the session TTL has not elapsed. A **new** `op_id` is a new mutation. `last_op_id` on the key is not the only check (another client may have written since). Clients (and SDKs) are responsible for keeping session and op ids.
2. A successful Get is not stale.
3. There is no consistency knob.
4. Failure is explicit (`Conflict`, `LeaseExpired`, `KeyNotFound`, `RetryLimited`, `Isolated`, `CeilingExceeded`, `SystemFailure`).

## 6. What SkipprDB is not

- Not a product HTTP API or billing surface.
- Not tenant/namespace plumbing (`table_id` is the engine catalog index; `hash_key` is the item pk). Fronts **MUST** put tenancy in the **composite catalog name**, not in `hash_key`.
- Not a connection registry.
- Not object storage on the user Get path (PITR archive is async; restore is `restore_table` — [wal.md](./wal.md) §10).
- Not a queue product. SQL is **native** ([sql.md](./sql.md)); scatter/JOIN is not a linearizable snapshot.
