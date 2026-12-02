# SkipprDB verification (normative)

Parent: [skipprdb.md](./skipprdb.md). This file is the engine verification program.

SkipprDB is built as a **test and verification program**. Production code exists to make the oracle green. A MUST with no deterministic test is **not implemented**. Writing engine code first and “adding tests later” is not SkipprDB.

TigerBeetle VOPR-style simulation is the model: **the same owner code**, a **simulated world**, a **seeded schedule**, a **checker**. Production **MAY** be multi-threaded; correctness does **not** rely on `std::thread` races or wall-clock sleeps.

## 1. Development order (hard)

For every behaviour change:

1. **Spec** — add or amend the MUST / MUST NOT in `specs/`.
2. **Named failing test** — unit, compile-fail, or simulator scenario. CI red.
3. **Minimum production code** — the simulator **MUST** call this code, not a parallel fake Put/Commit.
4. **Green + seed recorded** — then the next MUST.

**MUST NOT** implement a chapter whose Required tests are still unwritten. **MUST NOT** a second “correctness model” of the owner that tests can pass while production diverges.

## 2. Same code, simulated world

```text
seed u64
  → workload + fault schedule + topology
  → virtual-time event queue
  → partition owners  (production state machine)
       Clock + Log + Net + Alloc  are traits
  → checker (oracle)
```

| Production | Simulation |
|------------|------------|
| Tokio / pinned cores, real SPDK / io_uring | Same owner functions on a **deterministic executor** |
| Wall clock, NIC, NVMe | Injected `Clock`, `Log`, `Net` |
| Multi-thread allowed | Threads are a **schedule the sim permutes**, not a test that flakes |

`cargo test` **MUST** use the fake log ([wal.md](./wal.md) §11, [datapath.md](./datapath.md)). SPDK / DPDK / live metal **MUST NOT** be the correctness gate.

The owner state machine **MUST NOT** call `Instant::now`, `SystemTime::now`, `thread::sleep`, or an unseeded RNG. Time and entropy enter through injected traits. Production binds OS clock / CSPRNG at the process edge.

## 3. Layers

| Layer | Proves | Gate |
|-------|--------|------|
| **Compile-time** | Packed sizes, illegal states unrepresentable, forbidden APIs | `cargo test` + compile-fail (`trybuild` or equivalent) |
| **Codec** | `EngineKey`, Document, DocumentPath, `CoreCommand` frames, CRC | Table-driven + parser fuzz (§5) |
| **Named scenarios** | Every bullet in chapter Required tests + every [forbidden.md](./forbidden.md) item | Simulator or compile-fail |
| **Fault simulation** | Crash, reorder, drop, duplicate `op_id`, replica lag, clock skew on a replica | Simulator + seed |
| **Workload fuzz-in-sim** | Random (but seeded) op + fault streams against the **same checker** | Simulator; interesting seeds become named tests |
| **Hardware / live** | SPDK, DPDK, metal | Optional soak. **MUST NOT** mark a MUST done. |

Product wrap e2e is a **later** wrap gate. It does not prove SkipprDB WAL/Commit.

## 4. Determinism contract

- Every simulator run takes a **`u64` seed**. Failure output **MUST** print that seed and the last N events.
- The same seed **MUST** replay the same event order and the same checker result (bit-identical schedule, not “eventually the same”).
- **MUST NOT** `thread::sleep` as a wait for correctness. **MUST NOT** wall-clock timeouts as the oracle (`Duration` on the injected clock is fine).
- **MUST NOT** `#[ignore]` a Required-tests scenario because it flakes. Fix the schedule or the bug.
- Replica wall clocks **MAY** be injected skewed; TTL still follows the **primary** clock ([layout.md](./layout.md)).

## 5. Where fuzz fits

Fuzz is a **generator** for layers we already check. It is not a substitute for the checker.

| Kind | Yes | No |
|------|-----|----|
| **Parser fuzz** (`cargo-fuzz` / libFuzzer) | Document, DocumentPath, EngineKey, cluster frames. Fail closed, bounded alloc, no panic on junk. | “Fuzz the live cluster until it falls over” as the done gate |
| **Schedule fuzz** | Fuzzer bytes → seed / op mix / fault mix → **simulator + checker** | Unseeded `proptest` that cannot replay |
| **Corpus promotion** | Crashing or checker-failing seed **MUST** become a named scenario in the same change | Keeping a failing corpus “for later” |

`proptest` / `arbitrary` **MAY** wrap codecs **only** with an explicit seed and replay. A CI job that “runs 10k random cases” without printing a replay seed is not SkipprDB.

## 6. Simulator obligations

The harness **MUST** be able to:

- Crash a replica **before** coordinator Commit (unpublished abandoned after CommitLookup; Query does not serve).
- Crash **after** coordinator Commit, before publish (redo publish, no second apply).
- Crash **after** coordinator Commit, before other-owner apply (CommitLookup then apply; Query serves).
- Coordinator Isolated while index unpublished exists (Query Isolated, not skip-as-absent).
- Drop / delay / reorder WALFill; force WALPull; serve only when `applied_lsn == commit_lsn`.
- Duplicate `session_id` + `op_id` (one apply).
- OCC conflict on the same key (one commit, one abort).
- Different-owner secondary: persist both or neither.
- Two cores on one host: not two WAL voters.
- Unindexed SQL: one Ballista fragment per distinct `(host, core)` in `slot_owners` (not per slot); scatter on a non-primary Ready host after WALFill/WALPull catch-up; result **MUST NOT** pass a linearizable-snapshot checker; later page MAY see later Commits; **MUST NOT** PRVC; **MUST NOT** gossip Scan; **MUST NOT** Scan the write primary as a skip.
- `WHERE pk = ?`: one partition on a non-primary after WALFill; **MUST** pass per-key linearizability; **MUST NOT** pin the write primary.
- Nested DocumentPath Filter/SQL/write Predicate without JSON parse. `Contains`/`Size` on SS/NS/BS push to Predicate; `tags[0]` on SS is DF residual, not Predicate.
- Secondary Query `fetch_item`: Isolated item Get ⇒ Query Isolated; KEYS_ONLY posting never carries the document; item KeyNotFound omits the row.
- Increment of stored `f64` / decimal ⇒ `SystemFailure`; missing creates `i64`; SQL `n = n+1` on non-`i64` does not Get+Put ADD.
- SQL WHERE conjunct in Predicate AST is pushed to query(); DF-only full scan when pushdown applies is forbidden.
- Page-backed Put, crash before checkpoint: redo from WAL image, pages not required.
- Empty NUMA map: one process, lowest CPU; mixed `P` across hosts still majority-of-N host WAL; guest wrap is not the persist path; missing given WAL/page files fail closed.
- Successful ACK with N=1 is unrepresentable; RAM ACK / laptop persist profile is unrepresentable; a compile-time persist fork is unrepresentable.
- Arena mmap when HugePages absent; Put malloc is unrepresentable.
- SkipprDB SQL catalog is not a lake catalog; one Ballista spanning both is unrepresentable.
- Public SkipprDB Flight SQL / JWT in the engine is unrepresentable; Ballista on an unauthenticated fd is unrepresentable.
- `skipprdb` crate is this project.
- `cluster_key` is create-if-absent on cluster-view WAL, not compile-time, not a vault; rotate opcode unrepresentable; digest mismatch ⇒ SystemFailure; ACK is not ephemeral RAM.
- Default `ReturnValues::None` does not copy a document onto ACK; Put `UpdatedNew` is unrepresentable; wrap Get-after-ACK is not ReturnValues.
- Name/value alias maps and leftover `#` / `:` on the engine path are unrepresentable.
- Key bounds are one QuerySpec; OR / N query() as one Query is unrepresentable.
- Item used > 1_048_576 ⇒ CeilingExceeded { ceiling: 1_048_576 }; project copy-out is byte-range, not the full item; backfill is automatic, idempotent, cursor + WAL sync (not Transact).
- PathOp::Set of one field does not WAL the whole after-image; empty-path Set is Put.
- INCLUDE covering attributes on a v1 index WAL are unrepresentable (future consideration).
- WAL ACK is quorum Q of N (`N=5` → 3, `N=7` → 4); RF=3 as a constant is unrepresentable.
- PolyForm Shield 1.0.0 is the crate license.
- `put(&[u8])` is unrepresentable; `Document` decode of junk fails closed.
- `restore_table` of a complete `pitr_seq` is bit-identical on replay; incomplete Isolated; fence Isolates Puts; fake object store in `cargo test`.
- SQL `UPDATE` / `DELETE` without a user transaction: `query()` pages of 100 with `start_after`, one `transact` per page until empty; `SET path = literal` is PathOp::Set; re-scan from the start of WHERE is forbidden.
- SQL `UPDATE` / `DELETE` inside a user transaction with a 101st match: `CeilingExceeded { ceiling: 100 }`, supply `LIMIT 100`, no Commit.
- Transact of two item owners: coordinator = lowest SlotIndex; one Commit; Get of either key after ACK sees the write; Predicate false on one item ⇒ neither published.

**Checker (minimum):** unpublished never readable; coordinator Commit is the only atomic boundary for **user** Transact; `configure` backfill is cursor + posting WAL + sync, not Transact; WAL ACK is quorum **Q** of **N**, not a stored triple or RF=3; PathOp Patch does not log the after-image; send completion is never ACK (fake log completions are not TCP send-complete); write `Predicate` false never Commits; reads do not pin the write primary to skip WALFill; Increment never decimal-ADDs or coerces `f64`/decimal; Transact of N items is one Commit, not N.

SQL fragments **MUST** hit `SkipprEngine::query` / Get / Increment / `transact`. Ballista in `cargo test` **MAY** be a single-process scheduler ([sql.md](./sql.md)); it is not a second SQL engine.

## 7. Traceability (every MUST)

**Oracle** = `specs/**` MUST / MUST NOT.

When the `skipprdb` crate exists, `specs/verify-index.yaml` **MUST** map each:

- bullet in [engine.md](./engine.md) §9, [sql.md](./sql.md) §5, [indexes.md](./indexes.md) §6, [cluster.md](./cluster.md) §8, [wal.md](./wal.md) §13, and any other chapter Required tests list;
- numbered item in [forbidden.md](./forbidden.md);

to a **kind** (`compile_fail` | `unit` | `simulator`) and a **test name**. CI **MUST** fail if a listed requirement has no test, or if a test name does not exist.

Adding a MUST to a chapter **MUST** add a Required-tests bullet (or a forbidden.md item) **in the same change**. Chapters that currently fold into engine.md §9 (layout, write-read, datapath) **MUST** gain a bullet there or a chapter list — not a dangling MUST.

A Python (or Rust) checker **MUST** run in CI (`scripts/check-skipprdb-verify.py` or the crate equivalent). **MUST NOT** honour the index by convention.

Until the crate exists, the Required tests lists **are** the index. This design spec is incomplete if those lists shrink while MUSTs grow.

## 8. Compile-time bar (Tiger Style)

- `size_of` / `align_of` asserts for packed `CoreCommand` (64/64) and `MetadataRecord` (32/8).
- Compile-fail: opaque `&[u8]` keys, `put(&[u8])`, `Document` from unvalidated bytes, SQL on `CoreCommand`, tenant types in the engine API, `get_chunk`, compile-time `cluster_key`.
- Compile-fail: `slot_index(EncodedIdentity)`, `directory_start(HashKey)`, `ObjectId` where `SlotIndex` is required, directory start from `object_id` lo.
- Production `assert!` / fail-closed on CRC, tenancy-at-the-edge, replica-set membership. **MUST NOT** disable asserts in “release but skip checks.”

## 9. What “done” means

A SkipprDB implementation is **not** complete when the happy path Put/Get works.

It is complete when:

1. `verify-index.yaml` is 100% mapped and green under `cargo test` (fake log).
2. Parser-fuzz corpus of invalid codecs is fail-closed (bounded CI time + replay).
3. At least one long seeded simulator soak is in CI (fixed budget, replayable).
4. Forbidden.md has a negative test per item.

Hardware soak and product wrap e2e are extra. They do not replace (1)–(4).

## 10. Anti-patterns

- Sleep + hope.
- Testing a simplified clone of the owner.
- Unseeded fuzz as the only WAL/Commit proof.
- `#[ignore]` on a Required test.
- Live NVMe / kernel TCP ACK “because the sim is too fake.”
- Marking SkipprDB shipping because tests exist ([forbidden.md](./forbidden.md) #31).
