# SC-T07 · Recovery on running Aspire full

On 26 November 2026, the isolated live drill passed on Windows with Docker 29.8.2 (Linux/amd64), Aspire 13.6.5, Node 24.22.3 and pnpm 10.27.0. Runtime code source `47a618b12061f852333964ad752d942e5dc3d75b`. Images used the locked PostgreSQL 17.12, RustFS 1.0.7 and Metabase v0.65.6 pins.

```sh
pnpm test:recovery:full --isolated-fixture
```

The source and target became ready in 71.3 s and 73.2 s. The command took 213.9 s including both launches, verification and cleanup. Initial tool downloads and workspace build precede this timing.

| Check                      | Observed result                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Live backup                | One consistent OLTP dump contained both `merchant` and `mock_payment`. Separate dumps captured the actual warehouse, Dagster and Metabase databases. The archive also held the bytes read from the private RustFS object. Its manifest records the source commit, capture time, image pins and payload hashes.                                                                                                                 |
| Reset and target isolation | An incorrect confirmation was rejected. The correct run ID stopped the verified source AppHost and removed its owned containers and volumes. The archive was re-read from disk. The second AppHost used fresh PostgreSQL clusters, new RustFS storage and credentials. Source sentinels were absent from PostgreSQL, RustFS and Dagster. Metabase required initial setup.                                                      |
| Live restore               | PostgreSQL restored owners, grants and synthetic markers, verified authorized reads and writes, and denied cross-schema and warehouse writes by restricted roles. RustFS returned exact bytes and denied the old source credential and anonymous access. After restart, Dagster GraphQL returned the successful source job and a fresh Metabase session read the original collection. Anonymous Metabase requests were denied. |
| Cleanup                    | The runner removed the temporary archive, verified both stopped AppHost sessions, and checked that its Docker containers and volumes were absent.                                                                                                                                                                                                                                                                              |

The repair for an observed Metabase foreign-key failure keeps active session data and linked login history rows out of the dump while preserving the metadata schema and collection. The synthetic operator account is part of the fixture metadata. Its plaintext password stays in process memory. The PostgreSQL clusters recreate roles with fresh credentials and the archive restores database-local ownership and permissions.

| Exclusive OMP scope                  | Model               | Handoff   |
| ------------------------------------ | ------------------- | --------- |
| `postgres.mjs`                       | GPT-6.1 Terra, high | `d8b0f29` |
| `storage.mjs`                        | GPT-6 Luna, high    | `fecaddc` |
| `services.mjs`                       | GPT-6.1 Terra, high | `a77f224` |
| `archive.mjs` and `archive.test.mjs` | GPT-6 Luna, high    | `44853fd` |

Four OMP writer worktrees changed five distinct files. Two independent OMP reviews covered repository standards and G3-07 acceptance. The integration owner applied the fixes serially, then ran the full drill, archive tests and workspace verification. Linux CI covers the archive tests, standalone recovery, merchant integration, Chromium, protected Metabase and the other G3 fixtures. The full Aspire exercise was verified locally.

The evidence covers a single synthetic archive, fresh-target restore and reset at G3 scope. Deployment proxy/authentication, coordinated production-like backup and the M6 timed RPO/RTO and business reconciliation drill remain open. [Runbook](../runbooks/recovery.md)
