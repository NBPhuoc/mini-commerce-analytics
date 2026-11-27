# NFR-06 alert delivery investigation (#17)

Baseline CR-001, S06 NFR-06, A06 and SC05. Source commit
`15c6361d4e3de20fc3ab00a406e2d39b71f13133`, branch
`issue/17-alert-delivery`. This is a partial investigation, not acceptance.

## Existing paths and gaps

- Payment unknown and late signals are allowlisted JSON written to the API's
  console after the state change. Inventory invariant violations write an
  error to that console before the transaction rolls back. These producers do
  not themselves send a notification to an operator.
- Pipeline failures are Dagster run events; the freshness sensor emits an
  error on a state transition. The sensor checks every five minutes, and cannot
  report its own daemon being down. Neither producer implements an independent
  notification destination.
- Aspire captures resource output and has an authenticated dashboard, but this
  run did not demonstrate that all three event classes arrive as independently
  observable alerts there. A console line or a persisted Dagster event alone is
  not proof of operator delivery. The Dagster web and Mailpit endpoints have no
  application authentication configured in `infra/full/register.mts` and
  `infra/apphost/apphost.mts` respectively; loopback access alone is not an
  operator authorization boundary. Do not expose them as an alert inbox.
- The API payment signal is best effort after commit; a crash can lose it.
  The inventory signal covers the adjustment invariant path, not a continuous
  scan. See the [runbook](../runbooks/observability.md) for safe fields and
  investigation steps. PR #37 separately changes diagnostic storage and is not
  merged into this baseline.

## Observed isolated Full run

Node 24.22.3, pnpm 10.27.0, Docker server 29.8.2 and Aspire CLI 13.6.5 were
used. The CLI archive was downloaded from the official release and its SHA-512
matched the accompanying published checksum. `aspire ps --format Json
--non-interactive --nologo` returned `[]` before the run. Existing unrelated
Docker containers were left running and were not stopped or accessed.

```powershell
pnpm install --offline --frozen-lockfile --ignore-scripts
aspire restore --apphost infra/apphost/apphost.mts --non-interactive --nologo
pnpm build
$env:MEC_TEST_MEMORY_STORAGE = '0'
pnpm test:m5:full
```

The commands passed. The last command used the existing fixture's isolated
persistent Full graph and synthetic data; the fixture performed its own
cleanup. It exercised a broken pipeline and asserted a `pipeline_failure`
diagnostic without the injected connection string, preservation of the prior
stale publication, an explicit freshness-sensor evaluation, and recovery. The
output reported that the stale sensor signal had a safe run ID and cleared
after recovery. These assertions inspect selected captured and persisted
signals, not an operator destination or all runtime logs. No payment exception
or inventory inconsistency was induced in this run. No callback, credential,
raw identifier or diagnostic output is retained in this record.

## Remaining work

Implement and test an operator-protected local delivery path for all three
categories, including safe failure handling and the existing producer limitations.
On an isolated persistent Full graph, trigger each controlled synthetic
condition and verify arrival at the protected destination, unauthorized access
denial and redaction in the relevant live sinks. The present run does not prove
those properties. NFR-06 and this issue's alert-delivery work remain open.
