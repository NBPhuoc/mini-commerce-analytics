# PostgreSQL publication seam

`mec_elt.publication` is a database-only publication boundary. It does not extract
merchant data, run Polars/dbt, calculate controls, schedule Dagster, or authorize
commerce. It switches a complete candidate only after the later Dagster job has
built it and independently reconciled it against source controls from the same
merchant snapshot and cutoff.

## Dagster handoff contract

A later op/resource should provide a dedicated connection to the analytics
PostgreSQL database as `analytics_publisher`, with autocommit enabled and no
outer transaction. Inputs to `publish()`:

- `run_id`: stable opaque Dagster run identifier (up to 128 safe ASCII chars).
- `cutoff_revision`: nonnegative merchant journal revision captured in the
  source repeatable-read snapshot. Do not use an `updated_at` watermark.
- `cutoff_at`: timezone-aware UTC snapshot label; metadata, not the cursor.
- `candidate_schema`: run-specific `candidate_<lowercase_name>` schema, with
  every relation fully materialized for this cutoff (not changed rows only).
- `manifest`: JSON-serializable source cutoff, coverage/count/hash metadata;
  no PII, credentials, or raw provider payloads.
- `views`: mapping from stable lowercase BI view names to lowercase relations
  in that candidate schema. All names are composed as SQL identifiers and each
  relation must exist in PostgreSQL's catalog.
- `comparisons`: nonempty `ControlComparison` values created by independent
  source and candidate queries pinned to the same cutoff. Values and difference
  are exact integers (for VND/count controls); `difference` must equal source
  minus candidate. Any nonzero critical difference rejects publication. Keep
  noncritical exceptions explicitly labeled; never substitute dbt model totals
  for independently queried source controls.

The job holds `publication_lease(conn)` for the entire extraction/build/publish
run, not just the final transaction. With `blocking=False`, an overlapping tick
gets `PublicationBusy` and should skip/alert rather than start another run. Use
a dedicated connection because the advisory lock is session-scoped. A process
or connection crash releases it automatically.

`publish()` installs all stable views and the pointer in one transaction. The
`ops.publication_runs` row captures immutable cutoff, manifest, comparisons,
view mapping, and fingerprint; `ops.publication_events` is append-only operational
history. `published.status` exposes current version/cutoff, last success, stale
flag, and last error. A critical DQ rejection commits a rejection event and
stale marker but does not change the last-good views or pointer. SQL errors roll
back view and pointer changes, then mark the current publication stale in a
separate transaction. An identical manifest at the same revision and snapshot
time is an idempotent replay. A later snapshot at the same revision can advance
freshness and retain a new inventory snapshot. A historical candidate cannot
move the live pointer backward. Candidate schemas must be
unique per successful version and immutable after publication; this module
never rewrites or drops them, preserving prior versions for reader safety and recovery.

## Bootstrap and least-privilege grants

`infra/full/init.mjs` already creates `ops` and `published` owned by
`analytics_publisher`, gives `analytics_bi` `USAGE` on `published`, and sets
publisher default `SELECT` on future published tables/views. Run
`ensure_publication_schema()` as `analytics_publisher`. Do not grant `analytics_bi`
access to `ops`, candidate schemas, `raw`, `stg`, `core`, or `mart`.

The owner of each run-specific dbt schema must grant only the publisher read
access to candidate objects, for example (execute as the schema owner or admin,
substituting the concrete schema):

```sql
GRANT USAGE ON SCHEMA candidate_20261127_run123 TO analytics_publisher;
GRANT SELECT ON ALL TABLES IN SCHEMA candidate_20261127_run123 TO analytics_publisher;
ALTER DEFAULT PRIVILEGES FOR ROLE analytics_dbt
  IN SCHEMA candidate_20261127_run123
  GRANT SELECT ON TABLES TO analytics_publisher;
```

The `ALTER DEFAULT PRIVILEGES` grant is required only if that role will create
future relations in the same schema; PostgreSQL default privileges do not cover
objects created by other owners. Do not grant publisher `CREATE` on candidate
schemas or grant loader/dbt `CREATE` on `ops`/`published`. BI needs only
`USAGE` on `published` and `SELECT` on approved serving views (the existing
bootstrap defaults cover views subsequently created by the publisher). Keep
published view names to safe aggregates/marts; never publish raw or PII-bearing
candidate relations.

## Proof boundary

The focused PostgreSQL tests exercise atomic switches, rejected DQ retaining the
last-good pointer, same-cutoff replay/conflict, advisory-lock exclusion, safe
identifier rejection, and BI view-only access. This module does not wire Dagster
or Metabase, provide extraction/source controls, measure 30-minute freshness,
or prove the full commerce demo. Candidate retention currently has no cleanup
path; an operator must retain candidates until a separately reviewed retention
policy exists.
