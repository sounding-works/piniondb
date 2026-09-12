# SkipprDB cluster

Normative. Parent: [skipprdb.md](./skipprdb.md). Durability: [wal.md](./wal.md). This file is **who may write a slot** and **where replicas and gossip copies MAY live**.

Safety for **writes** is WAL persist plus compare-and-set on SkipprDB object version, plus one partition owner that both appends that log and publishes memory metadata. The **chosen membership map** is the same idea: in-memory PREPARE fences the old owner; membership WAL compare-and-set on generation `G` remembers who won. **MUST NOT** a host-local view file as authority. Heartbeat chooses **who should** write (liveness, one in-flight path, local ACK). Version compare (objects) and `G` compare (cluster view) choose **who may succeed** if two owners overlap (safety). Clocks are **not** in the write-safety argument. **MUST NOT** product-front owner leases. **MUST NOT** successor `sleep(ttl)` as a fence. **MUST NOT** PTP/TrueTime.

### Volatile RAM vs durable WAL

Same split as Raft persistent vs volatile state. **MUST NOT** collapse them.

| Layer | Lives where | Job | Crash |
|-------|-------------|-----|--------|
| Owner-core L1 | one pinned CPU | Single-writer publish. 64-byte header is one line so OCC does not pull the blob. | Gone. Not a cluster vote. **MUST NOT** treat MESI / three hosts’ L1 as quorum. |
| Volatile RAM (this incarnation) | owner process | Liveness and fencing: heartbeat suspicion, in-memory PREPARE fence, “I am primary,” in-flight table, published directory, optional Primary Read Lease grants, session positive cache, `cluster_key` / slot map **after WAL load**. | Empty. Not Ready until WAL replay. **MUST NOT** require remembering you were leader. Lost RAM ⇒ `Isolated` / reload / retry. |
| Durable WAL | majority of **N** devices | Who won: unpublished + coordinator Commit, cluster-view (`cluster_key`, `G`, live, sticky `slot_owners`, pins), session row, object version line. | Source of truth. Replay then publish. |

Heartbeat majority and PREPARE_OK majority are **liveness for this round**. They are **not** the atomic commit. The atomic fact is membership-WAL CAS on `G` (map) or coordinator Commit (user Transact). ACK waits for **publish after that Commit** so linearizable readers see the new version; publish is the read cut, not a second durability barrier. Gossip `CacheFill` RAM is not a voter.

**MUST NOT** fsync heartbeat or PREPARE_OK. **MUST NOT** treat published replica RAM as a write quorum. **MUST NOT** overread “RAM is not authority” into “coordination must hit the device.”

**v1 MUST NOT** let an arbitrary SkipprDB node persist WAL and then forward the ACK to a different “memory primary.” Linearizable cached reads need the metadata publisher to be caught up before ACK. That publisher is the partition owner. Splitting the roles adds a hop on every write and does not add safety. More throughput = more partitions (more pinned cores).

**Membership quorum is host quorum.** **Q** = `floor(N/2)+1` of Ready **hosts** is how the cluster agrees `G` **and** how WAL **ACK**s ([wal.md](./wal.md) §2). **MUST NOT** a stored replica-set triple. **MUST NOT** a hardcoded replica factor of 3. **N** is odd. Extra **gossip** RAM copies (`CacheFill`) are a **best-effort locality hint**. Those copies **MAY** miss. On miss the node **MUST** ask another node, pull WAL/pages, or forward to the owner. **WAL replicas** are the other Ready hosts — each applies in **its own** pinned process for that slot ([§1.1](#11-host-skipprdb)). **MUST NOT** require the same `core_index` or the same NUMA count.

**MUST NOT** a foreign compare-and-set store as the SkipprDB cluster-view or object ACK.

## 1. Membership

- **N** Ready engine **hosts**, **odd**. **N ≤ 255** in v1 (packed owner field). **MUST NOT** N=1 as a successful write ACK (Q would be coordinator-local only).
- `host_index` is `u16`, **1-based**. `0` is invalid. Values **> 255** **MUST NOT** appear in v1 maps.
- `core_index` is `u8`: the **pinned CPU id** of the write primary’s owner process on that host ([§1.1](#11-host-skipprdb)). **MUST NOT** the NUMA node id. CPU id `> 255` ⇒ fail closed in v1. Every Ready host is a WAL voter; each applies on its own pin. **MUST NOT** a `SKIPPRDB_CORES` env knob, cores-per-NUMA int, or ratio. **MUST NOT** require equal NUMA counts.
- Membership quorum = majority of **N hosts**: `floor(N/2) + 1`. **MUST NOT** count cores as voters.
- Self-only PREPARE **MUST NOT** install.

### 1.1 Host SkipprDB

SkipprDB **owns its deployment**. The auto-tune model is a **dedicated SkipprDB box**: the binary treats the cpuset, HugePages (or `mmap` fallback), and WAL/page devices it was given as its own and fills them under fixed safety ceilings. Shared hosts **MAY** use the **same** code with a smaller launch cpuset. **MUST NOT** a `SKIPPRDB_CORES` / cores-per-NUMA int or ratio. Placement is the cpuset, not an engine knob. **MUST NOT** a second ACK path.

Start **MUST** bind WAL + page devices (or files) the operator supplied. Missing device ⇒ fail closed. **MUST NOT** ACK without those devices (or a `cargo test` fake log).

At start the binary **MUST** read the OS NUMA map (`/sys/devices/system/node` or equivalent). It **MUST NOT** hard-code Ryzen/EPYC CCD counts. Empty or unreadable map ⇒ **one** owner process, pin the **lowest** CPU id in the allowed cpuset (no NUMA preference). **MUST NOT** fail closed for a missing NUMA map.

For each NUMA node (or the single fallback) it **MUST** start **one owner process**, bind the arena to that node when the map exists, and pin the owner loop to **one CPU** of that node (lowest CPU id in `cpuset ∩ node` when several are allowed). Extra CPUs in that node’s cpuset **MUST** be helpers (io_uring CQ, page flush, Ballista) for that process — **MUST NOT** extra owner loops on the same NUMA node (the WAL device already serialises). `core_index` **MUST** be that pinned **CPU id**, not the NUMA node id.

Each host publishes `pins[]` (CPU ids of its owner processes, length `P ≥ 1`). **MUST NOT** require equal `P` or equal CPU ids across hosts. Replica apply on host `h` uses `pins[h][slot % P_h]`. Packed `slot_owners.core_index` is the **primary** host’s pin for that slot.

Guest wrap **MUST** use local IPC (virtio-vsock, or a faster local transport SkipprDB selects at start). **Kernel TCP send completion is NEVER the ACK path.** **MUST NOT** hairpin a public product hostname. SkipprDB **MAY** run a small on-host mux that only demuxes to the owner process; persist still happens in that process.

`cargo test` **MAY** fake a single CPU. SPDK **MUST NOT** be required for that. `cargo test` **MAY** fake the log. **N** in a correctness test that ACKs a write **MUST** be odd; ACK is **Q** of that **N**. **MUST NOT** N=1 as a successful ACK.

## 2. Slot map (write ownership)

Not the key directory. 16_384 slots. Unindexed Scan grain is **not** this array: one Ballista fragment per distinct `(host, core)` in `slot_owners` ([sql.md](./sql.md) §1.2). **MUST NOT** 16_384 Scan tasks.

```text
slot = slot_index(cluster_key, HashKey(hash_key))   // DOMAIN_SLOT; 14 bits
```

Secondary and session owners use the same packed map: secondaries `slot_index(..., HashKey(secondary_hash_key))` (so a secondary whose hash key is `pk` is the item owner); sessions use `session_slot_index` (`DOMAIN_SESSION`) ([layout.md](./layout.md) §1.1).

Packed owner array, same on every node, lock-free reads. **Each owner entry is host and core, never core alone.** WAL voters are **all Ready hosts**. **MUST NOT** a `replica_hosts[slot]` triple.

```text
slot_owners[16384] of u16
u16 packed = (host_index << 8) | core_index
# host_index 1..=255, core_index 0..=255
size = 16384 × 2 = 32768 bytes
```

`slot_owners[slot].host_index` **MUST** be in `live`. `core_index` **MUST** be `pins[owner_host][slot % P_owner]`. WAL ACK is majority of **N** ([wal.md](./wal.md) §2). A Ready host **MUST** apply in `pins[h][slot % P_h]`. **MUST NOT** require `P` or CPU ids to match across hosts.

**Initial placement (`G = 1` only).** Compute once from the first Ready set, then persist. **MUST NOT** rehash every later `G`:

```text
live = sorted Ready host_index values     # |live| MUST be odd
slot_owners[slot].host = live[slot % live.len()]
slot_owners[slot].core = pins[live[slot % live.len()]][slot % P[that host]]
```

`pins[h]` is that host’s published CPU-id list ([§1.1](#11-host-skipprdb)). **MUST NOT** abort G=1 because `P` differs across `live`.

**Sticky owner.** A later `G` **MAY** change `live`. It **MUST NOT** move `slot_owners[slot].host` while that host remains Ready and caught up. If the owner leaves `live` (or cannot catch up), failover **MUST** be the **lowest** `host_index` in `live` that has `applied_lsn` caught up. If that set is empty, the slot is **Isolated**.

**JOIN.** A host **MUST NOT** enter Ready / vote until `applied_lsn == commit_lsn` for partitions it will serve (WALPull complete). After it is Ready, it is a WAL voter; majority is `floor(N/2)+1` of the new **N**. **MUST NOT** a joint old∪new WAL quorum. **MUST NOT** ACK a minority of current **N**.

If fewer than `floor(N/2)+1` Ready hosts can persist, writes **MUST** return `Isolated`.

**Cache placement (best effort, not write ACK).** Gossip copies **MAY** land on a bounded set of hosts. Purpose: locality so a Get can hit RAM nearby. **MUST NOT** treat gossip copies as a durability quorum. **MUST NOT** wait for those copies before ACK. **MUST NOT** full-copy the working set onto every host as a requirement.

Same `(live, G)` ⇒ same owner map (sticky). Digest:

```text
digest = siphash_2_4_64(cluster_key, DOMAIN_MAP || encode(live) || encode(slot_owners) || encode(pins) || G)
```

`encode(live)` is the sorted `host_index` values as packed little-endian `u16`s.

Peer table: `host_index` → pre-authenticated fd. **MUST NOT** send cluster frames on an unauthenticated fd.

Routing: compute slot → if this host is the write primary and this process’s CPU id equals `slot_owners.core_index`, run here; if this host is Ready, demux to `pins[self][slot % P_self]` (apply/WAL); else send on the owner host’s peer fd. Packet header **MUST** carry `G`. Stale `G` ⇒ reject + **MAP_UPDATE**.

## 3. Heartbeat

Cluster-wide among Ready peers.

- Membership heartbeat ACK = majority of **N hosts**. WAL ACK is the **same** majority (remote persist completions, not heartbeat).
- Period: auto-tuned, hundreds of milliseconds, ceiling **1 s**. **MUST NOT** an env knob.
- `T_fail` = **3** missed periods on the local clock.
- Owner that misses membership-majority heartbeat ACKs **MUST** stop **new** writes immediately, **MUST** stop granting **Primary Read Leases**, and **MUST** return `Isolated` until it is primary again (or a new primary exists). In-flight WAL persists already started **MUST** still complete or abort according to the log; **MUST NOT** ACK the client unless persist succeeded and this node still has the right to publish, otherwise return `Isolated` and let retry hit the new primary.
- **MUST NOT** a Holder TTL / write-holder lease timer. Fencing is this heartbeat rule plus PREPARE, not `sleep(ttl)`. **MUST NOT** batch user Puts behind a TTL to avoid thrash (group-commit WAL already auto-tunes; Primary Read Lease is a **read** proof and **delays** publish).

## 4. View-change (PREPARE / COMMIT)

Not on the Put path. Chooses the **write primary** for each slot after membership change. View id = `(G, membership, digest)`.

**In-memory PREPARE** fences the old owner. **Membership WAL compare-and-set on `G`** chooses and remembers the map (same OCC pattern as object version). Promised/committed `G` **MUST NOT** live only in RAM. **MUST NOT** a host-local view file as authority.

- Proposer = lowest `host_index` among putative live. If silent for one heartbeat period, next-lowest.
- Higher `G` wins.
- Same `G`, different digest ⇒ **abort**.
- A replica that prepared `G+1` **MUST NOT** propose `G+2` until one backoff tick (one heartbeat period).

Before proposing, the proposer **MUST** read the cluster-view record from the membership WAL ([layout.md](./layout.md) §7). If stored `G` is ahead of local, **install that map first**. `new_G = stored.G + 1` (or `1` if absent). `cluster_key` = stored key if present, else one CSPRNG mint for this propose. **MUST NOT** mint when the field is present. G=1 PREPARE **MUST** carry `cluster_key` so peers can verify digest before the first persist. Later PREPARE **MUST NOT** carry a different key; peers with a stored key **MUST** REJECT a mismatch.

```text
On missed heartbeat from P for T_fail: mark P suspect
live = Ready hosts minus suspects
if |live| < majority(N): do nothing

if I am proposer:
  cluster_key = stored_view.cluster_key if present else CSPRNG()   # mint iff absent
  new_G = stored_view.G + 1              # 1 if cluster-view absent
  new_map = sticky_failover(live, stored.slot_owners)
  # Keep owner if still Ready and caught up; else min(live ∩ caught_up); else Isolated
  digest = siphash_2_4_64(cluster_key, DOMAIN_MAP || encode(live) || encode(slot_owners) || encode(pins) || new_G)
  send PREPARE(new_G, live, digest, cluster_key_iff_mint) to live ∪ {self}
  wait PREPARE_OK from majority of N
  # Durable choose — membership WAL:
  stored = wal_get(cluster_view)
  if stored.cluster_key present and stored.cluster_key != cluster_key: abort
  if stored absent or stored.G < new_G:
      persist cluster_view {cluster_key, new_G, digest, live, slot_owners, pins}   # abort ⇒ do not COMMIT peers
  else if stored.G == new_G and stored.digest == digest:
      # idempotent; already chosen
  else:
      abort                              # stored.G > new_G, or same G different digest
  send COMMIT(new_G, live, digest)
  install map                            # only after WAL persist (or idempotent hit)
  drop every Primary Read Lease (new G)
  serve as primary only after this owner’s WAL is reachable for object writes
  if Primary Read Lease is enabled: honour the lease fence wait
      ([write-read.md](./write-read.md)) before the first publish
  cache gossip of newly local slots is optimistic (miss → WAL / other node)

if I receive PREPARE:
  if PREPARE.G < local.G: REJECT
  if PREPARE.G == local.G and digest != prepared_digest: REJECT
  cluster_key = stored.cluster_key if present else PREPARE.cluster_key   # G=1 mint
  if stored.cluster_key present and PREPARE carries a different key: REJECT
  if cluster_key absent: REJECT
  if digest != siphash_2_4_64(cluster_key, DOMAIN_MAP || encode(PREPARE.live) || encode(slot_owners) || encode(pins) || PREPARE.G):
      REJECT
  fence new writes and Primary Read Lease grants for T_prepare
  PREPARE_OK

if COMMIT matching prepared (G, digest):
  install map                            # proposer already won the membership-WAL compare
  COMMIT_OK

if COMMIT without a matching PREPARE:
  Get cluster-view from WAL; install if (G, digest) match; else drop

if no COMMIT before T_prepare:
  unfence
  remain on old G unless membership WAL cluster-view is already ahead
      (Get and install if stored.G > local.G)
```

`T_prepare` = **2** heartbeat periods.

PREPARE/COMMIT with the same `(G, digest)` is an **idempotent ACK**. Membership-WAL persist of the same `(G, digest)` is an **idempotent compare-and-set**.

A node that reboots **MUST NOT** serve from a remembered RAM map. It **MUST** load the cluster-view record from WAL (**including** `live`, `slot_owners`, `pins`), install that map, replay until `applied_lsn` caught up, and only then own slots ([§5](#5-join)). **MUST NOT** invent `slot_owners` from `live` except at `G = 1` propose.

## 5. JOIN

Empty cache arena. **MUST** load `(cluster_key, G, live, digest, slot_owners, pins)` from the membership-WAL cluster-view record and **install** that map. **MUST NOT** mint a new `cluster_key` on JOIN. Local NUMA discovery still runs so this host’s owner processes match published `pins[self]` (or JOIN waits until they do). If the record is absent, this host **MUST NOT** invent a map; it waits until a proposer commits `G = 1`. **MUST NOT** recompute `slot_owners` from `live` except as the G=1 proposer. **MUST NOT** require peer `pins` lengths to match. **MUST NOT** enter Ready / vote until WAL replay is caught up. **MUST NOT** serve as write primary for a slot until this host is the owner in that installed map **and** caught up. Cache catch-up **MAY** copy slots from Ready peers (per-key max version) but **MUST NOT** be required for correctness — WAL is source of truth for objects **and** for the chosen map. Checkpoint + WAL tail into empty arena as in [wal.md](./wal.md) §6.

New gossip-cache applies iff `incoming.version > local`.

## 6. MAP_UPDATE

Reject `G` mismatch with `{G, membership, slot_owners}` (32 KiB is acceptable on the mesh). A node that installs the new map **MUST** drop every Primary Read Lease.

Client (proxy) caches `(G, slot_owners)`, installs, recomputes owner, retries to the **new** owner.

- At most **3** hops per request, then fail (`Isolated` or `SystemFailure`).
- **MUST NOT** retry the dead primary.
- **MUST NOT** drop silently.
- Malformed reject without a map: fail; client **MAY** `GetMap` from a live peer.

## 7. Auth at the edge

Unauthenticated bytes **MUST NOT** enter the partition ring **or** Ballista shuffle. Handshake lives at the proxy/service front. The engine reads/writes **pre-authenticated fds** only.

SkipprDB **MUST NOT** invent a second mTLS stack in the core. **MUST NOT** verify JWTs. **MUST NOT** listen on a public Flight SQL port.

**MUST NOT** trust the vSwitch as an auth boundary.

## 8. Required cluster tests

Normative inventory. Execution: [verify.md](./verify.md).

- PREPARE same-G different digest abort
- PREPARE timeout unfence (old `G` still serves)
- New primary replays WAL before first write
- Cache miss on a non-owner fetches from another node, WAL/pages, or owner (does not fail closed solely for empty local slot)
- Caught-up replica Get/Query does not send Primary Read Version Check
- Client ACK does not wait for cache blit or CacheFillAck
- With Primary Read Lease enabled, new primary does not publish until the lease fence wait (2 × ceiling) elapses
- With Primary Read Lease disabled, new primary does not delay publishes for a lease wait
- Host 4+ join does not require full-copy of the working set
- Stale `G` + MAP_UPDATE ≤ 3
- Unauthenticated blit rejected before the ring
- Ballista fragment on an unauthenticated fd is rejected
- Public Flight SQL bind on SkipprDB is unrepresentable
- JWT parse in SkipprDB is unrepresentable
- Owner that misses membership-majority heartbeat Isolates new writes immediately (not a Holder TTL timer)
- Membership minority does not install `G+1`
- Packed `slot_owners` entry always contains non-zero `host_index` and a `core_index` field
- Two cores on one host are not two WAL voters
- Unindexed Scan fragment count equals distinct packed `(host, core)` in `slot_owners`, not 16_384
- WAL ACK is majority of **N** (`N=3` → 2, `N=5` → 3, `N=7` → 4)
- Heartbeat majority / PREPARE_OK without cluster-view WAL persist **MUST NOT** install `G`
- Owner-core L1 / MESI is not a WAL voter
- `N=5`, two hosts dead: Put still ACKs (3 of 5)
- `N=5`, three hosts dead: Put returns `Isolated`
- JOIN host is not Ready until caught up; then it votes
- Sticky owner: `G+1` that only changes unrelated `live` **MUST NOT** move a healthy owner
- Failover owner is the lowest Ready caught-up host after the sticky owner leaves `live`
- Truncate uses `min(applied_lsn among Ready, checkpoint_lsn)`
- Digest includes `live`, `slot_owners`, `pins`; same `G` different maps abort
- Compile-time `cluster_key` is unrepresentable
- rotate-cluster_key opcode is unrepresentable
- Empty-create stamps `cluster_key` into the cluster-view WAL iff absent; reboot / JOIN load from WAL, not a fresh CSPRNG
- G=1 PREPARE carries the minted key; later PREPARE with a different key is REJECT
- env / wrap `cluster_key` is unrepresentable as authority
- Wrong stored digest vs `cluster_key` ⇒ SystemFailure (does not remap slots)
- Cluster-view WAL compare-and-set: same `G` different digest aborts; same `G` same digest is idempotent
- Proposer crash after cluster-view persist, before peer COMMIT: JOIN loads `G` from WAL, does not invent a map
- Reboot **MUST NOT** serve a RAM-only map; empty until cluster-view load + WAL replay
- Vacuum of a user object **MUST NOT** delete the cluster-view record
- Cluster-view persist uses the membership WAL, not a second cluster handle
- Empty / unreadable OS NUMA map ⇒ one process, pin lowest CPU in the cpuset (not fail closed)
- One owner process per NUMA node when the map exists; `core_index` is that process’s CPU id, not the node id
- Hosts with different `P` still majority-of-N WAL ACK; each host applies on its own pin
- Two owner loops on the same NUMA node are not the default (helpers yes, extra owners no)
- Start missing the given WAL/page files ⇒ fail closed
- Successful ACK with **N=1** is unrepresentable
- Three processes + files ACKs majority of 3; a RAM ACK / laptop persist profile is unrepresentable
- Arena uses anonymous `mmap` when HugePages are absent; `malloc` per Put is unrepresentable
- A compile-time persist fork is unrepresentable
- Guest wrap uses local IPC (vsock or faster); hairpin to a public product hostname is rejected
