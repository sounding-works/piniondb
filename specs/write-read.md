# SkipprDB write, read, retry

Normative algorithms. Parent: [skipprdb.md](./skipprdb.md). Layout: [layout.md](./layout.md). Cluster: [cluster.md](./cluster.md). WAL: [wal.md](./wal.md). Indexes: [indexes.md](./indexes.md).

Fill-before-commit is allowed **if and only if** the directory/metadata pointer is unpublished until replica-set **Commit** succeeds ([wal.md](./wal.md) §3). Readers **MUST NOT** observe unpublished slots.

## 1. In-flight bound

At most **one** in-flight write per `(table_id, EngineKey)` (full identity encoding). A Transact **MUST** occupy in-flight on **every** identity in the set until ACK or abort.

The in-flight table is pre-sized (v1 ceiling **4096** entries, `u16` index, no heap per op). Excess writes **MUST** wait at ingress (proxy), not on the owner CAS loop. Different keys **MAY** pipeline. Overlapping Transacts **MUST** wait on the contended key (same as two Puts).

## 2. Write (owner)

```text
# 1. Durable retry (before Expected)
published = directory.lookup(table_id + encoded EngineKey)  # miss ⇒ load from WAL/pages on primary
if in_flight(table_id, key) and in_flight.op_id == op_id: join waiter; ACK same result
if in_flight(table_id, key) and in_flight.op_id != op_id: wait (one write per table+key)

if (op_id == 0) != (session_id == 0): SystemFailure   # both zero = dumb; else both set
session_id = unpublished header unpublished_session     # then zero that field before publish

if op_id != 0 and published.last_op_id == op_id:
    if body matches published: ACK WriteAck(published.version, published.last_op_id)
    else: SystemFailure

# RAM session positive cache (this owner, pre-sized 4096)
if op_id != 0 and ram_session hit and ring has op_id:
    if body matches: ACK from SessionOp   # MUST NOT WAL; MUST NOT use RAM expire_at as TTL authority
    else: SystemFailure
# RAM miss: NOT “new”. Read durable session on session owner (below). Then fill RAM.
# Durable expire_at < session-owner now ⇒ empty ring.

# 2. OCC (version is owner-observed unless the client passed Expected::Version)
# Expired (primary clock) ⇒ absent. MUST NOT v_base = N of the dead record (revive).
if published LIVE and expired:
    if op is Delete: return KeyNotFound
    match expected:
        Version(_): return KeyNotFound
        Blind | MustNotExist: v_base = 0   # Clear + version 1 in the same WAL record
else:
    match expected:
        Blind:        v_base = published.version or 0
        MustNotExist: if published is LIVE: return Conflict { attributes per ReturnOnCheckFail }
                      v_base = published.version or 0
        Version(v):   if published.version != v: return Conflict { attributes per ReturnOnCheckFail }
                      v_base = v
# Predicate on stored document (empty if absent/tombstone/expired). False ⇒ Conflict { attributes per ReturnOnCheckFail }. MUST NOT persist.

# 3. Transfer unpublished
# Put / Delete: unpublished slot or page run already DMA-filled (MUST NOT a second alloc).
# command.physical_slot is that image. Stamp version / last_op_id / CRC. pin.
# Patch: unpublished DMA is the PathOp command (+ Predicate trailer). Apply PathOps onto stored.
# WAL logs PathOps, not the after-image. Publish the after-image (new slot/run if it grew).
# Same-owner secondary postings (hash key = pk) are extracted from the after-image; they ride this persist / same WAL record for Put, or the Patch command record + posting bytes.

# 4. Durability barrier — unpublished + Commit ([wal.md](./wal.md) §3)
# Item owner (primary tree + same-owner secondaries) = unpublished command-log record, majority of N.
# Different-owner secondaries and session owner (op_id != 0) unpublished in parallel; ACK waits for coordinator Commit + every item-owner publish, not for index/session apply ([wal.md](./wal.md) §3.1).
# Owner loop MUST NOT block on the device wait (completion on a bounded ring).
# Send completion (TCP or SPDK Tx) is NEVER the ACK path. ACK is remote persist.
stored = owner_tree.get(version)       # MUST NOT scan WAL for the user key
sess = session_owner.get(session_row) if op_id != 0 else absent
# if sess has this op_id and body matches: ACK, no object persist
# if sess expired: treat empty; Clear sess when writing a new row
if stored present and stored.expire_at != 0 and stored.expire_at <= primary_now:
    if v_base != 0: abort KeyNotFound   # Expected::Version; MUST NOT N+1
    stored_or_empty = empty            # Blind / MustNotExist / Increment create
else if stored absent:
    if v_base != 0: abort KeyNotFound
    stored_or_empty = empty
else if stored.version != v_base:
    abort Conflict { attributes per ReturnOnCheckFail }
else:
    stored_or_empty = stored
if condition is Some and not eval(predicate, stored_or_empty): abort Conflict { attributes per ReturnOnCheckFail }
if stored_or_empty is empty:
    if stored was expired: clear object + same-owner secondary postings
    write new object at version 1
else:
    write new image (or vacuum clear) at v_base+1
    # secondaries: delete old posting / insert new as needed ([indexes.md](./indexes.md))
# MUST abort if stored last_op_id == op_id with mismatched body (SystemFailure)
# MUST persist session unpublished on the session owner in the parallel set when applying; session apply is after CommitLookup
parallel_unpublished(item_owners [, other_index_owners…] [, session_owner])  # majority of N each
coordinator persist Commit {op_id, commit_lsn}                              # majority of N; lowest SlotIndex among item owners
# definite abort ⇒ free slot, unpin, no publish
# crash before coordinator Commit ⇒ other owners CommitLookup absent, abandon unpublished
# crash after coordinator Commit ⇒ each item owner redo publish; others CommitLookup then apply; MUST NOT a second apply
# see Persist unknown (below)
# MUST NOT persist without the version compare. Blind persist is last-write-wins.

# 5. Publish
old = directory.cas(bucket, LIVE(slot))
metadata.upsert(object_id, version, slot, layout_len)
deferred_free.push(old)

# 6. Optimistic cache gossip (not ACK)
MAY send CacheFill of the complete record to other cache-placement hosts
# MUST NOT wait for replica apply. MUST NOT a CacheFillAck. MUST NOT ACK on send completion.
# WAL replicas eager-apply the log ([wal.md](./wal.md) §8); WALFill is not CacheFill and not write quorum.

# 7. ACK the client
return WriteAck { version, last_op_id: op_id, attributes }  # attributes None unless ReturnValues ≠ None
```

Replica **WAL apply** (not a client ACK): eager apply into DMA trees (`applied_lsn`). Put/Delete publish the logged image. Patch **applies PathOps** onto the stored committed document (**MUST NOT** require the after-image in the log). Gossip **cache apply** (not a client ACK) is **complete records**, not PathOp deltas:

```text
if incoming.version > local.version:   # CacheFill complete records, not WAL PathOp deltas
    fill new slot
    cas directory
else:
    reject                             # v6 after v7 MUST NOT apply
```

**MUST NOT** mutate a published slot. **MUST NOT** 128-byte hardware CAS on the record. **MUST NOT** seqlock.

### Persist unknown (WAL)

Device or replica completion **MAY** return **unknown**: unpublished or Commit may have reached majority of **N** or not. The **coordinator** **MUST NOT** guess. **MUST NOT** ACK. **MUST NOT** start a second persist for this `op_id` until a read of the **coordinator** logs for this `op_id` / Commit has resolved it.

```text
commit = coordinator logs have Commit {op_id, commit_lsn}
if commit present:
    treat as commit: every item owner redo publish if needed, ACK WriteAck / TransactAck
    # Commit is durable; RAM must catch up before ACK
else:
    treat as abort: free unpublished slots, no publish
    return Isolated   # client SDK retries the same op_id
```

Zero `op_id`: the engine cannot tell this attempt from another Blind write. **MUST** return `Isolated` without ACK (at-least-once on client retry — caller’s responsibility).

If this node lost the right to publish (fenced) after a **definite** persist: **MUST NOT** ACK; return `Isolated`. The committed image is in the WAL; the retry hits the new primary, matches `last_op_id`, ACKs. **MUST NOT** a second apply.

## 3. Read

**Catch-up is the read path.** Get, `query()`, and SQL fragments (including `WHERE pk = ?` Get and DataFusion residual) **MUST** pick a **Ready host that is not the write primary**, **WALFill / WALPull until** `applied_lsn == commit_lsn`, then serve from that replica’s DMA + trees **without** a per-read version RPC ([wal.md](./wal.md) §1).

`get(..., project)` / `QuerySpec.project`: pin the slot or page run; copy-out is a **byte-range** extract of those DocumentPaths ([layout.md](./layout.md) §2.1). `project: None` copy-out is the whole stored document. **MUST NOT** decode unused siblings. Pin occupancy is still the full slot/run until unpin.

That wait is **BAU**: one slower read catches the replica up for later reads. **MUST NOT** pin a read to the write primary to skip catch-up. If no non-primary replica can catch up ⇒ `Isolated`.

Writes (Put / Delete / Increment / Commit) stay on the write primary ([§2](#2-write-owner)).

A **caught-up WAL replica** **MUST** serve without Primary Read Version Check. Gossip `CacheFill` is not this path.

### Unindexed Scan (Ballista)

Multi-partition Scan / unindexed SQL **MUST** scatter **one** `query(QuerySpec)` (empty hash key) per **distinct** `(host, core)` in `slot_owners` ([sql.md](./sql.md) §1.2). **MUST NOT** one fragment per slot. Each fragment follows [§3](#3-read) (non-primary, WALFill, then walk with pushed `SortOp` / `filter`).

**MUST NOT** Scan a gossip-only `CacheFill` copy. **MUST NOT** Primary Read Version Check on this path. Result **MUST NOT** be one linearizable table snapshot. Each row is linearizable as of serve time; a later Scan page **MAY** see later Commits. **MUST NOT** freeze `applied_lsn` for the cursor.

WAL vote is quorum **Q** of **N**. **MUST NOT** a replica-count knob. **MUST NOT** a hardcoded 3.

A **gossip-only** `CacheFill` copy **MAY** serve a Get **iff** it proves `local.version == committed.version` and the record is complete (**Primary Read Version Check** or a valid **Primary Read Lease**).

**MUST NOT** serve because “the slot is non-empty.”

If this node has no proven copy, it **MUST** ask another node, **WALPull** missing log/pages (**write-through**), or forward to the owner. Miss is not failure.

Prefer a nearby **non-primary** caught-up replica when several proofs succeed. Correctness **MUST NOT** depend on NUMA.

Secondary Query follows [§3](#3-read) on a replica of the **index owner** (item owner when the secondary hash key is `pk`).

### Primary Read Version Check (required for gossip copies only)

Ask the **partition primary** for the committed 64-bit version **and** whether that object is live or expired, then serve local bytes only if the version matches **and** the primary says live.

**MUST NOT** require a quorum of cache payloads. **MUST NOT** treat `CacheFill` gossip as a proof. **MUST NOT** apply `expire_at` against this node’s clock. **MUST NOT** send this RPC on the happy path of a caught-up WAL replica.

```text
reply = PrimaryReadVersionCheck(object_id) to primary
if timeout or Isolated: return Isolated
if reply.expired or reply.absent: return KeyNotFound
if !local_complete or local.version != reply.version:    # miss
    if I am primary:
        coalesced WAL/page fetch (if not in directory)
        first sighting: serve, probation object_id, deferred-free (MUST NOT main LIVE)
        second sighting: MAY admit if hotter than CLOCK victim
        if expired or absent: KeyNotFound else serve
    else:
        ask another node, write-through, or forward Get to primary
        (counts toward MAP_UPDATE hop budget)
else:
    pin; copy-out at edge; unpin; return SlotView
```

`PrimaryReadVersionCheck` is a control-ring RPC. Primary answers from the slot **header** (`version`, `expire_at`) without touching the value. `wire_flags` bit 1 = absent, bit 2 = expired (version still filled so a cache can match; **MUST NOT** serve).

### Primary Read Lease (optional)

Not a core requirement. The primary **MAY** grant a short **Primary Read Lease** so a gossip cache node can serve matching bytes without a round-trip on every Get. This is still a **proof**, not a stale-ok flag. Caught-up WAL replicas do not need a lease.

Ceiling **L = 50 ms**, auto-tuned under that ceiling (not an env knob). No lease **MUST** last longer than L.

A grant **MUST** carry map generation `G` (already on the cluster header). A node that installs a different `G` **MUST** drop every Primary Read Lease immediately and fall back to **Primary Read Version Check**.

```text
if expire_at != 0 and expire_at <= primary_now: MUST NOT grant (object expired)
duration = L
if expire_at != 0: duration = min(L, expire_at - primary_now)
primary grants PrimaryReadLease(object_id, version, G, duration)
cache node starts a local monotonic timer of that duration on receipt
cache node MAY serve if local.version == lease.version
                    and local complete
                    and lease.G == installed G
                    and local timer not expired
cache node MUST NOT compare expire_at to its wall clock
same primary MUST NOT publish a newer version for that object
        until every outstanding lease it granted for that object has expired
```

If the primary cannot delay (lease table full) it **MUST** fall back to **Primary Read Version Check** and **MUST NOT** grant. `LeaseExpired` ⇒ client retries Get.

`Invalidate` is optimistic gossip only. **MUST NOT** treat it as a proof and **MUST NOT** use an invalidate acknowledgement to shorten the lease wait.

#### Failover (Primary Read Lease enabled)

Broadcasting every live lease to a new primary is **not** required.

The new primary **MUST** wait out the leases instead:

1. The old primary is **fenced**: it **MUST** stop publishes **and** stop granting Primary Read Leases (same isolation rule as stopping writes).
2. The new primary **MAY** answer **Primary Read Version Check** immediately (committed version from metadata / WAL). Serving the still-committed version is correct. Caught-up replicas of the new primary serve from `applied_lsn`.
3. The new primary **MUST NOT** publish a newer version, and **MUST NOT** grant new Primary Read Leases, until a **lease fence wait** has elapsed on a monotonic clock after it is installed **and** the previous primary is fenced.
4. Fence wait **MUST** be **2 × L** (v1: 100 ms). Waiting only `> L` leaves a window the size of one in-flight grant delay: a lease sent just before fence can arrive later, and the holder then runs a full L from receipt. Twice the ceiling covers that delay without a cache-copy quorum. Deterministic tests **MUST** inject this clock; wall clocks are not in the write-durability argument.

When Primary Read Lease is **disabled**, the new primary **MUST NOT** delay publishes for a lease wait.

This does **guarantee** strong consistency for the optional lease path: after the fence wait, every lease the old primary could have granted has expired on every holder, including holders that never saw the new map. Cache nodes that *did* see the new `G` already dropped their leases.

### Coalesce

Misses on the same `(node, EngineKey)` **MUST** share one in-flight fetch (WAL/pages or primary Get). Completion unblocks all waiters with the same result.

## 4. Primary failover

New primary **MUST** replay WAL / load checkpoint for the key before writes. **MUST NOT** treat peer gossip RAM as source of truth. Gossip-only cache nodes that have no valid **Primary Read Lease** **MUST** use **Primary Read Version Check** against the new primary before serving. If Primary Read Lease is enabled, the new primary **MUST** honour the lease fence wait in §3 before the first publish.

## 5. Retry storms

Per identity (authenticated client id when the proxy has one, else a bounded source bucket) a retry ceiling **MUST** exist (auto-tuned under a fixed safety cap; v1 cap **1024** outstanding retries per identity).

On excess, the proxy **MUST** either:

1. Return `RetryLimited`, or
2. Cheap exponential hang on the **open fd** (timer wheel: delay then resume). Hang **MUST NOT** use the WAL, **MUST NOT** pin a slot, **MUST NOT** run on the owner thread.

Hung connections occupy an admission slot. Extra sockets are new admission.

Idempotent replay of a **committed** result **MAY** return immediately without hanging.

## 6. Expiry Get

Get **MUST** return `KeyNotFound` when the **partition primary** (or a caught-up replica that applied that primary’s expire decision) says the object is expired or absent. **MUST NOT** free on that path. **MUST NOT** use a gossip node’s clock. Writes **MUST NOT** revive that generation ([layout.md](./layout.md) expiry). The sweeper **vacuums** leftover expired rows (bounded); it is not what makes revive impossible.
