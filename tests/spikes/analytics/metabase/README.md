# SP-05 · Protected Metabase runtime

Run from the repository root with Docker available.

```sh
uv run --no-project --python 3.12.16 python tests/spikes/analytics/metabase/protected_runtime.py
```

The fixture pins Metabase v0.65.6 and reads the PostgreSQL 17.12 image pin from the repo lock. Both pinned images must already be cached; no image pull is performed. It uses a dedicated Docker network, distinct source and metadata PostgreSQL containers, a random loopback HTTP port and disposable secrets. PostgreSQL readiness is checked over TCP so bootstrap never targets the temporary socket-only initialization server. Durability tuning is disabled only for the disposable Metabase metadata database to shorten migration startup.

Observed local run on 26/11/2026 passed these checks.

- The published fixture row was readable using the BI PostgreSQL login. That login was denied direct raw and synthetic PII reads.
- A real Metabase operator session ran the published query through the scoped JDBC role. The raw/PII query and a request without an authenticated session failed.
- After saving a synthetic question, the authenticated operator was denied creation of a public link. Metabase also used a generated session signing key.
- The containers, volumes, private network and temporary credential files were removed.

The extended fixture also exercises a restricted Metabase collection assigned to a local analyst group: an existing analyst session can read the question before membership removal and must be denied afterwards, while the admin retains access. Separately it revokes the PostgreSQL BI role's SELECT on the published view and requires a failed Metabase query from the existing admin session, followed by a Metabase health check. These are operator and database permissions, not merchant authorization.

Windows local run on 26/11/2026, Docker Server 29.8.2, Python 3.12.16 (cached `uv`):

```sh
"$LOCALAPPDATA/mec-g3-tools/uv.exe" run --no-project --python 3.12.16 python tests/spikes/analytics/metabase/protected_runtime.py
```

Exit 0. The restricted question was readable before membership removal and denied on the same analyst session immediately after; the admin could still read it. After the database SELECT revoke, the existing admin session's query returned HTTP 400 with a PostgreSQL permission-denied error and `/api/health` returned 200. The public-link, anonymous, and raw/PII denial checks passed. The fixture reported cleanup of its disposable resources. This is not a merchant access test.

M1 merchant API authorization does not yet exist; immediate revocation of merchant access through the real DB-backed merchant session and aggregate/export endpoints remains an independent SP-05 gate. This fixture does not prove that gate, data-plane analyst query permissions, full Aspire integration, or production roles.
