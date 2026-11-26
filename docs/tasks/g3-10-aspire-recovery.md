# #10 · Aspire full recovery worktrees

Start from CR-001 and main 46c5b17. Read AGENTS.md, docs/runbooks/recovery.md and SC02/SC05. The lead owns AppHost, runner, CI, package.json and evidence. Each delegate writes only its listed files under tests/integration/aspire-recovery. No shared worktree writes, live user data, arbitrary endpoints or secret output. Do not push or merge. Cache is shared and Docker disk is limited.

Context contract: ctx.containers maps oltp, analytics, storage, dagsterCode, dagsterDaemon, dagsterWeb and metabase to exact owned container IDs. ctx.urls maps api, dagster, metabase and storage to verified loopback origins. ctx.s3 is { endpoint: URL, bucket, access, secret }. ctx.docker(args, {input, encoding} = {}) returns trimmed stdout string, or Buffer with encoding:null; errors redact stderr. Any secrets read from owned container stay in memory. Marker is a 32-hex random string. Expected serviceEvidence should be a flat object containing runId and optional Metabase numeric/string ID and marker, no credentials. Independent modules do not import each other.

## live-pg

Scope `tests/integration/aspire-recovery/postgres.mjs`. gpt-6.1-terra, high.

Implement export functions seedPostgres(ctx, marker), backupPostgres(ctx), verifyFreshPostgres(ctx, marker), restorePostgres(ctx, files), verifyPostgres(ctx, marker). Deposit marker in both real OLTP schemas and a warehouse relation (use published schema or dedicated schema; issuer postgres only). Backup actual mec, randomly named analytics DB (read POSTGRES_DB through docker exec printenv), dagster and metabase databases, preserving ACL/owner but never dumping passwords or globals. Use one custom pg_dump per DB; files object keys oltp, analytics, dagster, metabase with Buffers. Restore to bootstrapped fresh target same component databases using clean/if-exists/single-transaction and verify owner/grant and read/write denials (SET ROLE with known IDs); target credentials stay fresh from Aspire. Avoid dumping real data; runner passes ownership-verified context. Metadata services will be stopped briefly by lead for restore and restarted. Test as possible with disposable pins, not a separate Aspire host. Consider tables preexisting on target and absent backup-only marker, no original test leakage.

## live-s3

Scope `tests/integration/aspire-recovery/storage.mjs`. gpt-6-luna, high.

Implement seedStorage(ctx, marker), backupStorage(ctx, marker), verifyFreshStorage(ctx, marker), restoreStorage(ctx, marker, buffer), verifyStorage(ctx, marker, buffer). Actual RustFS private bucket using only scoped app credentials via ctx.s3; reuse infra/object-storage/s3.mjs. Use deterministic safe marker object key, two roles proof optional but verify anonymous denial, exact bytes including binary markers and fresh volume absent after reset. Return backup Buffer, archive handled elsewhere. Avoid arbitrary endpoints or production objects.

## live-services

Scope `tests/integration/aspire-recovery/services.mjs`. gpt-6.1-terra, high.

Implement exports seedServices(ctx, marker), verifyFreshServices(ctx, expected), verifyServices(ctx, expected). Produce an actual Dagster run (repo synthetic_runtime_job) from existing dagster-code container and one actual Metabase metadata record (initialize via local setup endpoint with generated operator credentials, or verified supported API), capture minimal non-secret run id / marker / expected identifiers, not passwords/session token. Observe via live service API after restore and preserved anonymous denial. Fresh target before restore cannot see source run/Metabase metadata. Use bounded authenticated loopback HTTP, test-only operator and data. No real credentials. Reuse existing protected runtime functions as reference only. Runner will stop/restore/restart services, not your module. If Metabase scoped live proof needs temporary login, acquire a safe read-only SQL lookup from live metadata plus health; disclose scope clearly.

## live-archive

Scope `tests/integration/aspire-recovery/archive.mjs` and `tests/integration/aspire-recovery/archive.test.mjs`. gpt-6-luna, high.

Implement writeArchive(path,{ marker, files, serviceEvidence }) and readArchive(path) containing exact keys oltp,analytics,dagster,metabase,object, Buffers. Exclusive file, durable flush, bounded input, git commit and timestamp, image pins and checksum per entry and manifest, validate before restore. Strict evidence schema accept non-secret fields only (provide export names/constraints to lead, serviceEvidence JSON object with string values whose keys include runId and optional metabase identifiers; no passwords/token/URL). Reject malformed or corrupt/truncated and output only safe errors. Provide archive.test.mjs within your scope as needed. Reuse node standard APIs, no runtime resources. Canonical output of readArchive is same shape with verified Buffers.

