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

The local dashboard/log is the A06 destination; an external service or Mailpit
inbox is not required. Verify each producer reaches that destination before
adding any delivery mechanism. NFR-06 and this issue's alert-delivery work
remain open.

## Dashboard access and Full repeat · 27 November 2026

At `5e13e18`, Aspire 13.6.5 reported no running sessions before the test.
The CLI archive's SHA-512 matched the published checksum. Docker reported no
running containers; three unrelated stopped containers were left untouched.
The pinned Node, pnpm and Docker versions matched `infra/versions.lock.json`.

```powershell
$env:PATH = (Join-Path (Get-Location) ".tmp-issue17-cli\bin") + ";" + $env:PATH
$env:MEC_TEST_MEMORY_STORAGE = "0"
pnpm test:m5:full
```

During that isolated persistent Full run, an anonymous request to the dashboard
root returned 302 to login. The session URL returned 302 and issued a cookie;
the root returned 200 with that cookie. This local HTTPS probe bypassed
certificate validation, so it does not prove certificate trust or TLS export.
Neither the session URL nor cookie was recorded.

The authenticated Aspire CLI `logs` command retrieved resource logs for
`merchant-api`, `dagster-code` and `dagster-daemon`. During the run the code
resource contained `pipeline_freshness_check_failed`; its cause was not
established. The injected broken-connection marker `127.0.0.1:1/fixture` and
the string `postgresql://` were absent from those retrieved logs at the time of
inspection. After the fixture reported the failed publication and stale sensor
evaluation, neither `pipeline_failure` nor `pipeline_stale` appeared in the
retrieved Dagster code or daemon logs. The fixture invokes those evaluations
through separate `docker exec` processes, so this absence does not establish
whether ordinary scheduled executions reach the dashboard.

The Full command exited 0. Its fixture reported that the prior publication
remained visible and stale after the failed job, and that its explicit freshness
evaluation emitted a safe run ID and cleared after recovery. Its selected
captured output is not dashboard delivery evidence. Controlled payment
unknown/late, inventory
inconsistency and database outage were not injected in this repeat. Match each
injection to its signal and sensitive markers in the authenticated destination;
test ordinary Dagster scheduling separately. The CLI snapshots above do not
prove comprehensive live-log redaction or alert retention.

## Scheduled persistent Full investigation

At source commit `f06943e`, Aspire CLI 13.6.5 was downloaded from the
`microsoft/aspire` release and its SHA-512 matched the published checksum.
Before launch, `aspire ps --format Json --non-interactive --nologo` returned
`[]` and `docker ps` returned no running containers. The isolated fixture
owned its graph and volume; no other graph was controlled. Node 24.22.3, pnpm
10.27.0 and Docker server 29.8.2 matched the pins. Offline frozen install,
Aspire restore and `pnpm build` passed.

With `MEC_TEST_MEMORY_STORAGE=0`, `pnpm test:m5:schedule` completed
successfully. The ordinary 15-minute Dagster schedule published the synthetic
completed order and exact cash and delivery figures, with a reported lag of
321945 ms. During startup, authenticated Aspire CLI resource logs for
`dagster-code` contained `pipeline_freshness_check_failed`; `dagster-daemon`
and `merchant-api` did not contain that event at that snapshot. The cause of
the check failure was not established. A later snapshot contained no matching
signal; this is not a retention measurement.

This observation establishes that a scheduled sensor evaluation can reach the
authenticated resource log, unlike the earlier separate `docker exec`
evaluations. It does not establish delivery of a failed scheduled run, stale
publication, payment exception, inventory inconsistency or an induced
database outage. No complete log-redaction claim follows from this inspection.

### Failed fault-injection attempt

A second persistent `pnpm test:m5:schedule` run used an experimental
run-failure sensor. After its synthetic checkout completed, the operator
stopped that fixture's `oltp-postgres` resource and launched the operational
job through the fixture's Dagster daemon with a random run UUID. Launch
returned exit 0, but the authenticated code-resource log did not show a
matching `pipeline_failure` before the fixture timed out on an application
request and stopped its own graph. The attempted source restart then returned
exit 1 because the fixture had already removed its graph. Afterwards Aspire
reported zero sessions; three unrelated stopped containers were left untouched.
This experiment did not demonstrate failure delivery or an outage alert.

Independent review found that Dagster's run-status sensor initializes its
cursor after existing failure events, so that experimental sensor can miss a
failure before its first tick. It was removed rather than presented as a
complete delivery solution. Future fault injection needs a fixture that keeps
its owned graph alive independently of application-request timeouts and
restores the stopped resource before graph cleanup.

## Prepared follow-up

The independent `tests/integration/m6-alerts/run.mjs` fixture remains a
candidate, not NFR-06 acceptance. It owns a recovery-profile Full graph,
separate from application-request timeouts. Aspire session and container
ownership are rechecked before operations; an uncertain detached launch retains
the fixture lock.

The fixture now injects a mock-provider database failure and correlates the
payment alert to its order and attempt; corrupts one inventory balance and
correlates the invariant alert to its SKU and request; executes a failing
Dagster job with a synthetic exception marker and matches `pipeline_failure` to
the returned run ID; marks the current publication stale and matches the alert
to its published run; and disables only `analytics_publisher`, requiring a new
sensor failure tick and log record while Dagster remains queryable. It restores
each changed role, inventory row, constraint and publication flag. Log checks
decode nested JSON strings before checking generated canaries, tokens and the
Admin password.

These are fixture assertions, not live delivery evidence. The fixture has not
run on Full; the #27 owner controls the shared Aspire window. NFR-06 remains
open for coordinated live validation and any unresolved dashboard/TLS or
retention requirements. Payment exception and all other delivery claims remain
unaccepted until that run completes.

The follow-up resolves the analytics target from the owned container's
`POSTGRES_DB`, validates its generated name, and waits for a post-publication
healthy freshness tick before injecting faults. Matching stale and outage logs
uses record identities rather than counts in a rolling tail. The failure relay
includes original event time and an initialization-boundary replay label; see
the runbook for clock, duplicate-delivery and cursor-reset limitations. These
changes do not constitute a Full run or acceptance evidence.

Non-Full checks:

- `node --test tests/integration/m6-alerts/signals.test.mjs`: 9 passed.
- `node --check` on the five changed M6-alert/recovery JavaScript files passed.
- `pnpm exec prettier --check` on those files and `git diff --check` passed.
- `./.tmp-issue17-uv/bin/uv.exe run --locked --directory data/elt pytest -q -c pyproject.toml tests/test_signals.py`: 14 passed.
- The new sensor-order regression first failed with forward-before-overlap logs, then passed after merging both ascending pages by storage ID.

These checks cover local logic and syntax only. Aspire Full and live log delivery
were not run; the shared graph remains owned by the #27 agent.

## Isolated alert fixture attempt · 27 November 2026

At `6c7d6bd`, the dedicated `issue/17-alert-live-fixture` worktree was
clean. Aspire CLI 13.6.5, Node 24.22.3, pnpm 10.27.0 and Docker server
29.8.2 were selected. Before launch, Aspire reported no sessions and Docker
reported no running containers. Seven named `mec-*-pilot-*` volumes existed.
Aspire SDK restore completed successfully.

The fixture was launched once with `MEC_M6_ALERT_FULL=1` and
`MEC_TEST_MEMORY_STORAGE=0`:

```powershell
$env:PATH = "C:\Users\phcng\AppData\Local\mec-issue27-aspire-13.6.5\bin;" + $env:PATH
aspire restore --apphost infra/apphost/apphost.mts --non-interactive --nologo
$env:MEC_M6_ALERT_FULL = "1"
$env:MEC_TEST_MEMORY_STORAGE = "0"
node tests/integration/m6-alerts/run.mjs
```

**Failed, exit 1.** The Full graph became ready and the fixture reported both
M3 cart/quote and order/reservation checks passed. It did not report a pass for
any of the five alert deliveries. The exact failure is unknown: the launch
wrapper retained only allowlisted progress messages and discarded the
unrecognized error to prevent credential or canary output. No retry was made.
This attempt therefore proves neither alert delivery nor log redaction.

Afterward Aspire reported no sessions and Docker reported no running
containers. The fixture lock was absent and no `mec-rustfs-recovery-*` volume
remained. All seven previously listed named pilot volumes remained present;
their contents were not inspected. A stopped recovery-labeled container from
two hours earlier remained untouched. The fixture automatically runs its
owned-resource cleanup on failure; no global prune or manual cleanup was run.
The discarded failure details and automatically cleaned fixture graph limit
diagnosis. NFR-06 remains open, including dashboard/TLS and retention.

## Failure-diagnostic follow-up

The failure in the `6c7d6bd` run cannot be reconstructed from the retained
evidence. After the last reported M3 pass, the fixture checks the guest cookie,
executes the initial Dagster publication, and then begins payment injection;
the discarded error does not establish which failed. The pipeline execution
uses the recovery runtime's 90-second command timeout; timeout is a possibility,
not an observed cause.

The fixture now emits `M6_ALERT_FAILURE` with a fixed stage, a restricted error
category and allowlisted repository stack locations. Arbitrary exception text,
assertion values, environment, process output, paths and payloads are withheld.
The outer cleanup failure is reported separately. A missing stack or a generic
category can still require local investigation; this is not a complete log
redaction guarantee. Do not pipe the retry through an allowlist that discards
these records or publish other raw process output.

Run the fixture only during an explicitly coordinated exclusive Full window,
after verifying the pinned toolchain, no active Aspire/Docker graph, and
preserving unrelated containers and volumes. Use the command above without an
output-filtering wrapper. Do not retry automatically. NFR-06 remains open.

## Retry preflight blocked · 27 November 2026

At `f86537845914a4a90c797df828520cbfdba1e14b`, the alert worktree was
clean. With the pinned CLI directory prepended using the Windows `;` path
separator, Aspire reported `13.6.5`, Node `24.22.3`, pnpm `10.27.0` and
Docker server `29.8.2`. Aspire reported no sessions and Docker reported no
running containers. No Docker CLI, Aspire or dotnet process was present in
the process snapshot. Seven named pilot volumes remained; one stopped
recovery-labeled container was present and was not touched.

The prior #27 attempt retained its worktree lock after an uncertain lifecycle.
The reported forensic inspection found no resources owned by that attempt,
but did not establish that its daemon requests had settled. The empty session,
container and client-process snapshots above cannot establish that either;
the alert fixture's lock is worktree-local, not a daemon-wide exclusion.
Therefore an exclusive, safe daemon window was not established and **the Full
fixture was not launched**. No alert-delivery or redaction result is claimed.

No prior pilot resources, private directory or locks were removed or adopted,
and no global cleanup ran. A coordinated retry requires independent resolution
of the prior uncertain daemon work and a fresh exclusivity check; the retained
lock must not be treated as permission to take over or clean up that work.
NFR-06 remains open.

## Coordinated retry after Docker restart · 27 November 2026

The coordinator reported a clean Docker Desktop restart, exit 0, after
checking that no containers or Aspire sessions were running. The new Docker
Desktop session was `a10f1bae-c999-4c12-94ba-9a2faebc3499`, reported running;
the coordinator reported that all seven prior pilot-owned volumes remained.
This restart ended the previous daemon lifetime. The prior #27 worktree,
private directory, locks and existing resources were not adopted or removed.

At source commit `7c835a3`, the alert worktree was clean. The pinned Aspire
CLI reported 13.6.5, Node 24.22.3, pnpm 10.27.0 and Docker server 29.8.2.
Immediately before launch, Aspire reported `[]`, Docker reported no running
containers, seven pilot-named volumes and no recovery-named volumes; the
alert worktree's fixture lock was absent. The process snapshot found no Docker
CLI, Aspire or dotnet processes. The coordinator supplied the exclusive
window; these snapshots alone do not enforce daemon-wide exclusion.

One fixture run used `MEC_M6_ALERT_FULL=1`, `MEC_TEST_MEMORY_STORAGE=0` and
the pinned CLI directory prepended with the Windows path delimiter:

```powershell
$env:PATH = (Join-Path $env:LOCALAPPDATA "mec-issue27-aspire-13.6.5\bin") + ";" + $env:PATH
$env:MEC_M6_ALERT_FULL = "1"
$env:MEC_TEST_MEMORY_STORAGE = "0"
node tests/integration/m6-alerts/run.mjs
```

**Failed, exit 1.** The Full graph reported ready after 121.8 seconds. The M3
cart/quote and order/reservation checks passed. The fixture emitted the
following structured diagnostic twice; no payment-alert pass or subsequent
alert-delivery pass was reported:

```text
M6_ALERT_FAILURE {"stage":"payment exception","category":"error details withheld","frames":[]}
```

The diagnostic does not establish the underlying error or whether the
payment injection completed. Output was captured in memory and only fixed
progress lines and validated structured diagnostics were surfaced; there were
no other nonempty output lines. No retry was made.

After the fixture returned, Aspire reported no sessions, Docker reported no
running containers, seven pilot-named volumes and no recovery-named volumes,
and the alert worktree's lock was absent. Counts do not independently prove
volume identity or content. No manual cleanup or global prune was performed.
This failure is not evidence of alert delivery or comprehensive log redaction;
NFR-06, dashboard/TLS, retention and release acceptance remain open.

## Payment-stage diagnostic follow-up

The coordinated retry retained only the structured diagnostic above, not raw
fixture or service logs. It does not identify the failed operation. The
payment stage queries the order version, disables the mock role, requests an
attempt through the Storefront proxy, inspects API logs, and restores the
role. The request helper has a 12-second timeout and parses the response as
JSON; a timeout, transport failure or non-JSON response can therefore produce
an error without an allowlisted fixture frame. These are hypotheses, not
observed causes. The provider pool has a three-second connection timeout,
but that does not prove the full request completes within 12 seconds.

The fixture now reports fixed payment substages and fixed categories for
timeout, syntax and type errors, without error messages, response bodies or
arbitrary stack paths. Provider restoration retains its own substage; the
original failure is reported before restoration. The existing cleanup and
ownership checks are unchanged. No live alert or redaction claim follows from
these changes.

## Coordinated Full alert retry · 28 November 2026

At `7aac444b513a5222bbf71ad7b1cd80692b64b1d2`, the coordinator
reported that the separate #27 pilot had stopped cleanly after its 65-minute
test and supplied an exclusive window. Before launch, Aspire 13.6.5 reported
no sessions, Docker 29.8.2 reported no running containers, and no Aspire,
Docker CLI or dotnet process appeared in the process snapshot. Node was
24.22.3 and pnpm was 10.27.0. The alert fixture lock was absent. Ten
pilot-named volumes and four stopped containers were present; they were not
inspected internally, adopted or removed.

One isolated synthetic Full fixture was run with the pinned CLI directory
prepended using the Windows `;` separator:

```powershell
$env:PATH = (Join-Path $env:LOCALAPPDATA "mec-issue27-aspire-13.6.5\bin") + ";" + $env:PATH
$env:MEC_M6_ALERT_FULL = "1"
$env:MEC_TEST_MEMORY_STORAGE = "0"
node tests/integration/m6-alerts/run.mjs
```

**Failed, exit 1.** Full reported ready in 69.6 seconds. The M3 cart/quote
and order/reservation checks passed. No alert-delivery pass was reported.
The fixture emitted the following diagnostic twice:

```text
M6_ALERT_FAILURE {"stage":"payment attempt request","category":"type error","frames":[]}
```

The category does not identify the underlying error or establish whether the
payment injection completed. The launcher captured output in memory, surfaced
only fixed progress lines and validated structured diagnostics, and withheld
zero other nonempty lines. No raw service output, credentials or canaries are
recorded. No retry was made.

After the fixture returned, Aspire reported no sessions and Docker reported
no running containers. The same ten pilot-named volume names and four stopped
container IDs remained present; no recovery-named volume or alert fixture lock
remained. These observations do not verify volume contents or other worktree
locks. The fixture performed its own cleanup; no manual or broad cleanup was
performed. The final process snapshot found no Aspire, Docker CLI or dotnet
process; the PowerShell postflight command exited 1 because that process query
found no matching processes.

This failed attempt does not prove alert delivery or comprehensive redaction.
NFR-06, dashboard/TLS, retention and release acceptance remain open.

## Transport-diagnostic follow-up

The request helper uses `fetch` with a 12-second abort signal and rejects
redirects; it also parses the response body as JSON before returning. A fetch
transport failure, rejected redirect, or body-stream failure can produce a
type error. A JSON syntax failure and the helper's timeout have separate
categories. None is established as the cause of the recorded run. The merchant
commits the attempt before accessing the separately pooled mock provider, and
maps provider exceptions to an unknown outcome; the three-second pool connection
timeout is not a bound on the entire request.

Diagnostics now map only four exact `TypeError.cause.code` values to fixed
transport categories: `ECONNREFUSED`, `ECONNRESET`, `UND_ERR_SOCKET`, and
`UND_ERR_CONNECT_TIMEOUT`. Unknown causes remain generic; a redirect is not
inferred from arbitrary exception text. No messages, cause contents, URLs or
payloads are emitted. These categories describe the client-side failure, not
whether the payment attempt committed. No live retry or acceptance is claimed.

## Merged-branch Full alert retry · 28 November 2026

One synthetic Full fixture ran at merged branch HEAD
`facbc9e8e13472da354cf6b0e5d40845f8f94fa7`. The worktree was clean.
Preflight reported Aspire 13.6.5, Node 24.22.3, pnpm 10.27.0 and Docker
server 29.8.2. Aspire reported no sessions, Docker no running containers,
the alert worktree lock was absent, and no Aspire, Docker CLI or dotnet
process was observed. Ten pilot-named volumes and four stopped containers
were present. These snapshots do not enforce daemon-wide exclusion.

The launcher prepended the pinned Aspire directory with the Windows `;`
separator, set `MEC_M6_ALERT_FULL=1` and `MEC_TEST_MEMORY_STORAGE=0`,
and ran `node tests/integration/m6-alerts/run.mjs` once. It captured both
streams in memory, surfaced only fixed progress and validated diagnostic
records, and withheld zero other nonempty lines.

**Failed, exit 1.** Full was ready in 61.0 seconds. M3 cart/quote and
order/reservation checks passed; no alert-delivery pass was reported. The
fixture emitted this record twice:

```text
M6_ALERT_FAILURE {"stage":"payment attempt request","category":"transport connection reset","frames":[]}
```

The client-side reset does not identify which component closed the connection
or whether the payment attempt committed. It does not by itself establish a
source defect. No retry was made; investigate before another run.

Postflight Aspire reported no sessions, Docker reported no running
containers, the alert lock and recovery-named volumes were absent, and the
same ten pilot volume names and four stopped container IDs remained. The
process snapshot included two `docker` processes; their identities and
lifetimes were not established. Resource names and IDs do not prove volume
contents or the state of other worktree locks. No manual cleanup or broad
prune ran. This failure proves neither alert delivery nor comprehensive log
redaction; NFR-06 and the other release gates remain open.

## Payment transport investigation and diagnostic preparation

The retained `facbc9e` record identifies `ECONNRESET`, not its origin. The
fixture's graph was cleaned; no persisted attempt or raw service evidence is
available in the recorded artifact. M3 success predates the initial Dagster
publication and does not prove either HTTP process survived until payment.

The shared helper waits 12 seconds for headers and JSON body; the browser
proxy buffers the request, waits up to 15 seconds for API headers, maps fetch
failures to 502, then streams the upstream body. A reset before headers or
during that stream can surface at the client. Disabling `mock_runtime`
terminates its existing database connections; provider access uses a separate
pool with a 3-second connection timeout, not a total request deadline. The
merchant commits the attempt and operation key before provider lookup. Provider
errors normally transition the attempt to VERIFYING and emit the alert after
commit, but failures in that transition or a process exit can prevent the
response or signal. A reset alone cannot distinguish these cases or prove
whether the attempt committed.

On a future failed payment request the fixture first attempts to restore and
verify `mock_runtime` login, before best-effort diagnostics. A restore failure
is reported separately without replacing the original failure. It then makes
read-only Storefront and API liveness requests and queries the synthetic order
and original operation key for a committed attempt. If found, it checks the
authenticated resource log for the exact `payment.outcome_unknown` order and
attempt identity. It emits only fixed states and validated synthetic UUIDs;
no key, raw logs, body, URL, token, payload or error detail is emitted. These
post-restore observations are point-in-time snapshots and may change; the
original request may still commit or log afterward. The diagnostic does not
repeat the payment or establish end-to-end availability. No source fix is
justified by the retained evidence.
Any output capture must retain the new `M6_ALERT_PAYMENT_DIAGNOSTIC` record
and the optional allowlisted `causeCode` field without forwarding other output.
No Full run or alert acceptance is claimed by this preparation.

No-Docker verification: `node --test tests/integration/m6-alerts/diagnostics.test.mjs tests/integration/m6-alerts/payment-diagnostic.test.mjs tests/integration/m6-alerts/signals.test.mjs` passed 20 tests. Scoped ESLint and Prettier checks passed on the changed fixture files and this evidence.

## Post-restore diagnostic run · 28 November 2026

One synthetic Full fixture ran at `ae9ae0de0df000aec4ae45423000c41b712bccf4`
in the clean `issue/17-alert-live-fixture` worktree. The pinned Aspire CLI
reported 13.6.5, Node 24.22.3, pnpm 10.27.0 and Docker server 29.8.2. The
pinned CLI directory was prepended using the Windows `;` separator.
Preflight reported no Aspire sessions, running Docker containers, Aspire,
Docker CLI or dotnet processes, recovery-named volumes, or alert worktree
lock. Ten pilot-named volumes, one other `mec-` volume and four stopped
containers were present. These snapshots do not enforce daemon-wide exclusion
or establish the state of other worktree locks.

The launcher set `MEC_M6_ALERT_FULL=1` and `MEC_TEST_MEMORY_STORAGE=0` and
ran `node tests/integration/m6-alerts/run.mjs` once, capturing both streams
in memory. Only validated structured diagnostics and fixed progress messages
were retained. Full became ready in **59.3 seconds**; the M3 cart/quote and
order/reservation checks passed. No alert-delivery pass was reported.

**Failed, exit 1.** The fixture emitted the following post-restore
point-in-time observation and the same failure record twice:

```text
M6_ALERT_PAYMENT_DIAGNOSTIC {"storefront":"responded-2xx","merchantApi":"unavailable","attempt":"not-observed","alert":"not-checked"}
M6_ALERT_FAILURE {"stage":"payment attempt request","category":"transport connection reset","frames":[],"causeCode":"ECONNRESET"}
```

No separate provider-restore failure was reported. The observation does not
prove that the attempt could not commit later, why the API was unavailable,
or which component reset the connection. The alert was not checked because
no committed attempt was observed at the snapshot. No payment or fixture
retry was made. The graph was cleaned by the fixture, so the snapshot cannot
be revisited on that graph.

Postflight reported no Aspire sessions, running containers, recovery-named
volumes, alert worktree lock, or Aspire, Docker CLI or dotnet processes. The
same ten pilot volume names, other `mec-` volume name and four stopped container
IDs remained present. Names and IDs do not establish volume contents. No
manual cleanup, broad prune, Gitleaks scan or push was performed. The failed
run does not prove alert delivery or comprehensive redaction; NFR-06 and the
remaining release gates remain open.

## Idle connection failure investigation

The pinned `pg` 8.23.1 / `pg-pool` 3.14.0 forwards an idle client's
`error` to its pool after removing the client. A no-Docker synthetic client
released into a real pool and then emitted an error caused Node 24.22.3 to
exit 1 when the pool had no error listener. The provider and merchant identity
pools lacked listeners; the API health and analytics pools, worker pools and
pilot diagnostics pool already had listeners.

Both previously unhandled pools now emit a fixed structured
`database.idle_client_error` record identifying only the database boundary.
The listener does not handle active queries or alter payment recovery. The
focused synthetic regression checks real pool eviction, active-query rejection,
safe output and the actual API liveness route without PostgreSQL or Docker.
This establishes a possible failure mechanism, not the cause of the earlier
Full run. It is not evidence of real backend termination, payment recovery,
or alert delivery; those require a separately authorized isolated run.

## Full preflight blocked · 28 November 2026

At `4f9b298a6fc9d2443c269aad21f13614e5a7c094`, `pnpm install
--frozen-lockfile` and `pnpm build` passed, including the merchant API build.
The build emitted Ant Design directive and bundle-size warnings. Node
24.22.3, pnpm 10.27.0, Docker server 29.8.2 and Aspire 13.6.5 matched the
pins; the Aspire directory was prepended to the Windows PATH. Aspire reported
no sessions, Docker reported no running containers, and the process snapshot
showed no Aspire, Docker CLI or dotnet process. Ten pilot-named volumes were
listed; none were modified or removed.

No coordinator-provided exclusive window was established. Empty snapshots and
a worktree-local lock do not exclude another daemon client or prove ownership
of the shared window. The Full fixture was not launched, no private IPC
results were produced, and no payment was attempted. Existing locks, stopped
containers and volumes were not removed or adopted. NFR-06 remains open.

## Repeat preflight · 28 November 2026

At `570db593ce4f89e764fc49683b04b7de5f332dab` (documentation-only
successor to `4f9b298`), `pnpm install --frozen-lockfile` and `pnpm build`
passed, including the merchant API build. The build reported Ant Design
directive and bundle-size warnings. Node 24.22.3, pnpm 10.27.0, Docker server
29.8.2 and the pinned Aspire executable 13.6.5 matched the toolchain pins.
Aspire reported no sessions, Docker reported no running containers, and a
process snapshot found no Aspire, Docker CLI or dotnet process. The alert lock
was absent; ten pilot-named volumes and four stopped containers were listed.

No coordinator-provided exclusive window was established. These snapshots do
not exclude other Docker clients. The Full fixture was not launched and no
payment, alert-delivery or cleanup result was produced. Existing resources and
locks were not removed or adopted. NFR-06 remains open.

## Coordinated single Full attempt · 28 November 2026

The coordinator established an exclusive Docker/Aspire operator window; this
is an operational assumption, not protection against non-cooperating clients.
At `82dab2693a1f5b52354fb88c45987270038ebc31`, the worktree already had
uncommitted evidence changes. The coordinator reported that the frozen install
and full `pnpm build` passed at `4f9b298`, with later commits evidence-only.
Node 24.22.3, pnpm 10.27.0, Docker server 29.8.2 and Aspire 13.6.5 matched
the pins. The pinned Aspire directory was prepended to the Windows PATH with
`;`. Aspire reported no sessions, Docker no running containers, and the alert
lock was absent. Four stopped containers and ten pilot-named volumes were
present; the process snapshot found no Aspire, Docker CLI or dotnet process.

Exactly one invocation of `node tests/integration/m6-alerts/run-safe.mjs` used
`MEC_M6_ALERT_FULL=1` and `MEC_TEST_MEMORY_STORAGE=0`. The private IPC wrapper
reported the M3 cart/quote and order/reservation checks passed and that the
mock-provider outage produced a correlated payment alert. It then reported
`M6_ALERT_FAILURE {"stage":"pipeline failure","category":"assertion failed"}`,
`M6_ALERT_CLEANUP safe`, and child exit status 1. No cause beyond that
sanitized diagnostic is established. The overall fixture failed; no pipeline
failure delivery or later alert checks are claimed.

Postflight showed no Aspire sessions, running containers, alert lock or
recovery-named RustFS volumes. The same four stopped container IDs and ten
pilot-named volumes were listed; their contents were not inspected. No manual
cleanup, retry, broad prune or Gitleaks scan was performed. NFR-06 remains open,
including the remaining alert checks and dashboard/TLS and retention gates.
