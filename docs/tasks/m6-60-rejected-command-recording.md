# Rejected-command security recording · #60

## Requirement and observed gap

S03 requires safe security outcomes for rejected privileged actions. S11 requires
rejected commands to record a safe security log independently, without claiming
a successful business audit, event or effect. The current access-admin path can
reject during authentication, controller authorization, input validation or
the transaction's live session/role recheck. Its committed `DENIED` audit and
operation key for a business conflict are not a substitute for recording the
other rejection paths. The HTTP telemetry currently records method/status, not
an independent action-specific security record.

`recordPilotDiagnostic` is intentionally optional and best-effort: its bounded
queue can drop events during saturation or a database error. The existing #60
prototype likewise drops individual events at a global rate limit, and its
unexported in-process loss metric or a summary that cannot be emitted while the
sink is unavailable cannot establish external loss monitoring. Neither is a
suitable source of truth for this requirement.

## Failure boundary to resolve before implementation

The three properties below cannot all be guaranteed during an indefinitely
unavailable storage service or unbounded input: keep memory/storage bounded,
preserve every rejection record, and continue returning the same 4xx response
without waiting. A bounded queue eventually fills; a successful `write` call or
an in-process counter does not prove durable storage or independent alerting.
A crash after a 4xx response but before the record commits also loses that
rejection. The baseline requires recording rejected commands but does not state
how the public response or readiness must behave when that security sink is
unavailable. The old prototype must not be promoted as closing that gap. The five Admin account mutation operations in `packages/contracts/openapi/v1.yaml` currently list 200/400/401/403/404/409 but not 503. Their implementation already uses `UNAVAILABLE` for database failures; making a separate security-store gate return 503 adds an availability dependency and requires explicit OpenAPI, generated-client and UI/error-handling review.

## Decision record for review

| Candidate                                          | Preserves ordinary 4xx                                                                                                                                    | Sink outage and flood                                                                                                    | Remaining requirement                                                                                                   |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Existing best-effort stderr/diagnostics            | Yes, while the API itself is healthy.                                                                                                                     | Bounded queues and rate limits can discard individual denials; a warning via the same broken sink may also disappear.    | Does not prove S11 individual records or independent loss visibility.                                                   |
| Synchronous durable security admission and outcome | Yes after the independent record is durably acknowledged; uncertain/full/unavailable gate returns generic 503 before dispatch or before sending a denial. | In-flight work is bounded and denials are not intentionally dropped; unavailable storage reduces command availability.   | Requires reviewed 503/error contract, capacity/isolation, crash reconciliation and an independent health/alert channel. |
| Independently operated durable collector           | Yes while collector admission is acknowledged and available.                                                                                              | Collector outage, saturated durable spool or network partition still requires the same bounded-admission or loss policy. | The repo does not establish the collector, its durable acknowledgment, retention/ACLs, capacity or monitoring.          |

Recommend the second candidate for initial design review because PostgreSQL is
already the source of authoritative OLTP state. This is conditional on a
separate append-only security boundary with restricted grants, independently
observed capacity and a reviewed fail-closed 503 contract; it is not a decision
that the existing merchant transaction or optional diagnostics table supplies
those guarantees. If the project must retain the original 4xx even during an
indefinite sink outage, it must explicitly accept and monitor potential loss or
supply an independently durable admission service. No finite local queue can
provide an unconditional guarantee.

## Candidate for review: durable security admission

A separate, restricted append-only security store can make the trade-off
explicit without using a business audit, business outbox or operation key:

1. A bounded admission gate reserves capacity before dispatching a privileged
   command. It is not a substitute for authentication, authorization or the
   transaction's current-session/current-role recheck. If the store or bounded
   capacity is unavailable, the candidate fails closed before executing the
   command, returning a generic retryable service-unavailable response. This is
   an observable availability change from a possible 401/403/404/409 and must be
   reconciled with existing contracts and user-enumeration requirements; it is
   a proposal, not a currently approved behavior.
2. Assign a server-generated UUID to each admitted attempt, and store the
   decision as an append-only record before writing a rejected response. Use a
   small fixed action/outcome catalog; never store URL, route parameters,
   request bodies, credentials, free-text reason or untrusted identity. Carry
   a validated correlation identifier only under a documented trust rule. A
   repeated idempotency key does not authorize replaying a previous decision or
   suppressing a newly observed rejection; each request gets its own attempt ID.
3. Security recording must use a separate bounded connection/transaction,
   not the transaction that is rolled back for a denied command. An already
   committed business conflict, including its intentional audit/operation-key
   record, remains a business result: a subsequent security-store failure
   cannot roll it back or falsely report the business effect as absent. Response
   choice for that ambiguous boundary must be defined and tested explicitly.
4. A record or admission outcome that is not durably acknowledged is uncertain.
   Retry the same attempt identity without producing duplicate security events;
   do not claim a recorded outcome merely because a timeout or disconnect
   occurred. Process crash and ambiguous commit outcomes require a queryable
   durable admission/attempt record and an explicit reconciliation state.
5. Disk exhaustion, a stalled database, connection loss and a full admission
   gate must be observable outside the impaired sink, for example by independent
   process liveness/readiness and operator alerting. If the independent observer
   is absent or unavailable, the system must report that monitoring is
   unproven; an in-memory metric alone is not evidence of notification or of
   30-day retention. Define scoped grants, capacity, retention and the behavior
   of archived copies under #56 before treating the design as operational.

This candidate requires a deliberate decision about which command classes are
subject to admission, pre-auth rate/flood controls, storage and availability
policy, and error contracts. A global gate can itself enable denial of service;
a per-route quota can allow attackers to suppress another tenant's events if
isolation and reserved capacity are not proven. The repo's current role/audit,
queue and retention policies do not settle those choices. Implementing a new
schema, shared middleware or external durable collector without resolving them
would assert guarantees not established by the current evidence.

## `account.lock` committed outcome versus security-store failure

The candidate must not equate a security-store failure after business dispatch
with proof that `account.lock` failed. The current access-admin transaction can
commit an account lock or commit a `DENIED` audit and idempotent business
`CONFLICT` before the controller has a response. A subsequent failure or
ambiguous acknowledgment while recording/releasing the independent security
attempt cannot undo that commit. In particular, an Admin may lock their own
account when another active Admin exists. The original session is then revoked;
a retry must still pass current authentication and role checks and may return 401. The idempotency key is never authorization to view an old result.

The current Admin UI preserves a pending idempotency key for an identical
operation in memory while a request fails, but displays a generic failure. A
reload loses the in-memory key and a changed reason changes the operation
identity. Thus returning a generic retryable 503 after a possible commit can
mislead the operator into believing no lock occurred and does not establish safe
replay or recovery after reload or revocation.

Proposed contract for review, not current behavior:

- Distinguish **admission unavailable before dispatch** (known no business
  command was executed) from **outcome unknown after dispatch** (the command may
  have committed). Both are safe 503 responses, but use separate allowlisted
  machine codes and Vietnamese messages. Do not label the latter as failure or
  promise that no account was changed. Specify the new response schemas in the
  OpenAPI operation and regenerate and check clients; `UNAVAILABLE` alone does
  not communicate this distinction in the current UI.
- After an unknown result, the Admin UI must not report failure or silently
  issue a new mutation/key. Show that the outcome needs verification, retain the
  original operation/key safely across the relevant retry window if that can be
  done without persisting sensitive reason/PII, and require reauthentication as
  usual. Any retry must use the same key and re-run current authentication,
  role and transactional checks. A reload, changed input, invalidated session or
  insufficient permission must not be treated as a safe automatic retry.
- A permitted result lookup or audit workflow, if added, must authenticate the
  **current** actor and authorize access under current roles, returning only a
  minimal safe result. Never accept the key, attempt ID or correlation ID as a
  bearer capability; a locked, disabled, revoked or no-longer-Admin actor
  must not recover a previously authorized response. For self-lock, route the
  operator to another currently authorized Admin for verification; do not
  bypass revocation. If no authorized observer is available, leave the outcome
  unknown rather than infer success or failure.
- Security attempt identity is independent of the business idempotency key:
  record each admitted HTTP attempt with a server-generated identifier. A
  storage timeout must not synthesize a `DENIED` outcome; a durable admission
  without an acknowledged decision remains unresolved until it can be queried
  and reconciled. Duplicate inserts for the same security attempt must be
  idempotent even if commit acknowledgment is lost.

The scope boundary also needs an explicit decision. In the current controller,
`account.lock` parses its body before `mutate()` performs authentication; a
wrapper only around `mutate()` misses that rejection. Malformed JSON or an
oversized body can be rejected by the HTTP parser before the controller is
entered. The design must define whether those pre-dispatch failures are security
commands and how they are observed without logging raw bodies or URLs. Likewise,
when the gate itself rejects an unbounded number of requests while every
persistent sink is unavailable, it cannot both persist an individual outcome
for each rejected request and keep all resources bounded. Classifying such
responses as outside the admitted-command boundary is a policy decision, not
proof that every arriving request was durably recorded.

Required fault tests include an actual successful lock followed by security
outcome-write failure; actor self-lock followed by revoked-session retry; a
committed `CONFLICT` followed by the same failure; lost database acknowledgment;
unchanged and changed idempotency keys; reload or missing local key; and an
unauthorized status lookup. Assert the business row/audit/operation-key state,
the response's declared certainty, no duplicate mutation and no disclosure to
a revoked actor. A bounded flood test must include exhausted admission and a
separate legitimate Admin command, with explicit accounting for unadmitted
requests and independently observable degraded health.

## Verification required

- Enumerate privileged S11 action routes explicitly, including auth failure,
  controller role denial, direct-ID denial, input rejection and live
  transaction recheck. Assert an independent record for each observed rejected
  request and no secret, body, reason or raw route parameter in the record.
- Inject slow/full/unavailable security storage, delayed acknowledgment,
  uncertain commit, duplicate attempts, process crash, disconnect and recovery.
  Assert bounded in-flight work, no unrecorded 4xx, no duplicate decision for
  one attempt ID, and no successful business effects attributed to a rejection.
- Exercise the already-committed `CONFLICT` result separately, including replay
  after authorization changes. Verify store failure cannot misrepresent a
  committed operation or let a revoked actor recover a previous response.
- Flood one action while sending a separate privileged denial. Demonstrate the
  selected admission and isolation policy with the specified public response;
  monitor loss, gate exhaustion, storage outage and shutdown from an
  independent observer. Include Windows stderr behavior if it remains a sink.
- Run isolated PostgreSQL integration tests with restricted grants, transaction
  failure and rollback, then verify retention/copy boundaries and actual pilot
  operator evidence under #56. Do not call synthetic fixtures acceptance of
  operational 30-day retention.

No code, schema, deployment setting or response behavior is changed by this
note. No tests have been run for this candidate.
