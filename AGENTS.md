# AGENTS.md — SkipprDB

This repository is **SkipprDB**: a standalone strongly consistent partitioned key-value database with native SQL. It is **not** Skippr Cloud, FoundationDB, or DynamoDB.

License: **Apache-2.0**.

## Specs

Normative MUST / MUST NOT live in [`specs/`](./specs/skipprdb.md). Status: **design**. Not shipping.

Native surface only: `SkipprEngine`, `EngineKey`, `Document`, `table_id`, `Predicate`, `QuerySpec`, `PathOp`, and SQL. **MUST NOT** Cloud tables, `CloudTables.*`, FoundationDB / FDB, DynamoDB string compile, or a second home for these chapters.

## Principles

1. One engine, one ACK, one crate.
2. Compile-time guarantees: illegal states unrepresentable.
3. Same owner code in the seeded simulator, laptop, and production metal ([verify.md](./specs/verify.md)).
