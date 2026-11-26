# SP-05 · Protected Metabase runtime

Run from the repository root with Docker available.

```sh
uv run --no-project --python 3.12.16 python tests/spikes/analytics/metabase/protected_runtime.py
```

The fixture pins Metabase v0.65.6 and reads the PostgreSQL 17.12 image pin from the repo lock. It uses a dedicated Docker network, distinct source and metadata PostgreSQL containers, a random loopback HTTP port and disposable secrets. PostgreSQL readiness is checked over TCP so bootstrap never targets the temporary socket-only initialization server. Durability tuning is disabled only for the disposable Metabase metadata database to shorten migration startup.

Observed local run on 26/11/2026 passed these checks.

- The published fixture row was readable using the BI PostgreSQL login. That login was denied direct raw and synthetic PII reads.
- A real Metabase operator session ran the published query through the scoped JDBC role. The raw/PII query and a request without an authenticated session failed.
- After saving a synthetic question, the authenticated operator was denied creation of a public link. Metabase also used a generated session signing key.
- The containers, volumes, private network and temporary credential files were removed.

App-side merchant access and immediate session revocation, distinct operator groups and the full Aspire profile remain open. The [SP-05 SQL fixture](../sp05/README.md) covers independent version-pinned read and export assertions.
