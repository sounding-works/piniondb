# SkipprDB metering

Normative emission. Parent: [skipprdb.md](./skipprdb.md). This file is what the engine **MUST** expose as counters. Product price books are out of this tree.

## 1. Four axes (sources)

| Axis | SkipprDB source |
|------|-----------------|
| vCPU time | Work **inside** the owner/datapath loop (busy-poll slices, op count × measured slice). **MUST NEVER** `getrusage` / host process CPU% (DPDK PMD spins 100%). |
| Memory time | Reserved cache arena bytes × wall time for the store. |
| Bytes stored | **Layout** occupancy, not `payload.len()`. Durable stored bytes = WAL + checkpoint page occupancy for that object (and its index postings). |
| Network | Client copy-out and client ingress. **MUST NOT** treat internal cache-fill copies as customer egress. |

**MUST NOT** invoice WAL or page replication factor (that is cost of goods, not a customer byte multiplier).

**MUST NOT** a v1 compression axis.

## 2. Layout bytes

### Cache stored bytes

For each LIVE or tombstone record: size-class size, or `page_count * 4096` for page-backed objects.

Directory, `slot_owners`, the cluster-view record, **write-session** rows, and the Get-miss **probation** table are platform overhead. **MUST NOT** bill those bytes to a customer in v1.

### Durable stored bytes (disk)

WAL record bytes plus checkpointed 4K pages that still hold the object (and secondary postings).

```text
metered = wal_bytes(object) + page_bytes(object) + posting_bytes
```

**MUST NOT** multiply by host replica count.

## 3. Network

Count:

- Client copy-out = projected compact `Document` used-bytes (`project: None` ⇒ `logical_len` of the stored record). Fronts MAY add their protocol overhead on a product meter, not here. **MUST NOT** bill the pinned slot/run when copy-out is a subset.
- Internal CacheFill frames **MUST** be a separate counter (`ns_cachefill_tx_bytes`). **MUST NOT** map that counter onto customer network egress.

## 4. Emission

The engine **MUST** provide counters a wrapper can scrape:

```text
ns_cache_layout_bytes
ns_wal_bytes
ns_page_bytes
ns_network_client_tx_bytes
ns_network_client_rx_bytes
ns_cachefill_tx_bytes
ns_owner_loop_ns          # monotonic work time inside the loop
```

Auto-tune **MUST NOT** grow env knobs for batch size to “make the meter look nicer.”
