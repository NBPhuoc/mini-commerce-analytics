# Password-reset notification delivery · #30

## Scope and current behavior

S11 requires a protected, expiring reference for the reset-delivery secret, a
deterministic Message-ID per logical notification, and PENDING/SENT/FAILED/
UNKNOWN delivery outcomes. An ambiguous SMTP result requires review before
resend; S12 T59 also requires a one-use reset link absent from logs. The public
reset response must remain generic for known and unknown accounts.

At integration `7745dd53da2883db126358dae31480a6390f20a3`,
`IdentityAuthService.requestPasswordReset` commits the token digest and audit,
then sends the reset link directly through Nodemailer. The raw token exists
only in memory; send errors are swallowed, no reset notification identity or
attempt is recorded, and there is no reproducible delivery after a crash.
The existing commerce notification worker has deterministic message identities
and attempt states, but its business events require an order and its delivery
path renders order notifications. A reset cannot be placed in that path without
an explicitly reviewed extension. Adding a Message-ID to the current immediate
send alone would not provide crash recovery or the required attempt lifecycle.

## Secret-reference options

| Option                             | Benefits                                                                                                                                                                                                | Decisions and failure boundaries                                                                                                                                                                                                                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| External expiring secret reference | Keeps token material outside the general outbox; a worker resolves an opaque, short-lived reference.                                                                                                    | No compatible secret service is established in the repo. Availability, deletion, ACLs, recovery and atomicity between the database commit and secret creation must be specified.                                                                                               |
| Encrypted token envelope           | An authenticated ciphertext and key version can be persisted in a restricted reset-delivery record; a fresh random nonce and associated data bind notification, account and expiry.                     | API and sender need narrowly scoped key access. Key provisioning, rotation, restore and envelope expiry/deletion must be established. The database, logs, general outbox, analytics and backups must never contain the raw token.                                              |
| Keyed deterministic derivation     | An opaque random reset-delivery ID plus a versioned dedicated key can derive the token reproducibly without persisting the raw token; only its verification digest and non-secret reference are stored. | This needs a reviewed derivation protocol and domain separation, key access for the issuer and sender, version retention across pending deliveries, rotation and restore rules. Anyone with the key and reference can derive an active link; do not reuse the JWT signing key. |

These are design candidates, not an accepted implementation. In every option,
the existing 30-minute expiration and single-use digest check remain authoritative;
the sender must not produce a usable link after expiry or for an ineligible account.
The secret reference is not a contact address and must not appear in output,
telemetry or analytics. Separate privileges must prevent extractors, unrelated
services and ordinary interactive roles from reading reset delivery secrets.

## Recommended minimal default for review

Use a dedicated authenticated encrypted envelope in PostgreSQL, with a
non-secret delivery ID as the protected reference in a separate reset-delivery
command. Keep the existing independently generated 256-bit random token and its
digest-based, one-use verification unchanged. Node's `crypto` AES-256-GCM
avoids a new stack dependency. A fresh 96-bit nonce, a versioned 256-bit key and
canonical associated data binding the delivery ID, account ID and exact expiry
protect each envelope. Nonces are randomly generated, so non-reuse is a
probabilistic property, not an absolute guarantee. An active-row uniqueness
constraint on `(key_id, nonce)` is useful defense in depth, but cannot detect
reuse after rows are deleted or an older database snapshot is restored. The key
lifecycle must set and enforce a conservative per-key encryption-invocation
limit, account for failed transactions as well as committed writes, and rotate
before the limit or whenever reliable accounting is lost. The implementation
must either retain a durable independent nonce/invocation ledger or create a
fresh write-key epoch after restore; it must never infer lifetime uniqueness
from the restored table. Authentication failure, an unknown key ID or an
expired/consumed token must fail closed without sending.

This uses one database transaction for digest, critical audit, protected
envelope and delivery command, avoiding the cross-store commit gap of an
external secret service. Compared with keyed derivation, it preserves today's
independent random token and avoids defining a new reproducible-token protocol.
Both designs expose active reset links if the dedicated key and the associated
database records are compromised. The sender must therefore receive only the
dedicated envelope key and minimal database privileges; compromise of that
key is an active-reset incident, not a reason to use the existing JWT key.

The API and sender receive a separately provisioned, stable key and explicit
key ID; absent or malformed key configuration fails closed. Local test runs
use independently generated synthetic keys. Pilot provisioning may derive a
purpose-separated key from its existing recovery secret only after reviewing
that trust boundary and recovery procedure; the raw master or JWT key is never
passed as the envelope key. Retain the previous key version until its last
possible 30-minute envelope has expired or been resolved, then remove it.
Rotation changes the write key ID; reading accepts only explicitly configured
versions. A missing version must hold the affected delivery for investigation,
never silently generate a replacement key or token.

Database backups may contain the restricted ciphertext and key ID, but not
plaintext tokens or encryption keys. Operators must preserve the key separately
from database archives under the existing protected pilot recovery process.
During ordinary operation, an unavailable or wrong key keeps deliveries unsent
and reports a sanitized failure; the key error alone must not invalidate or
delete existing reset verification digests, invent replacement keys, or expose
token material in evidence. A point-in-time restore is different: it must apply
the quarantine and token invalidation described below even when the old key is
missing or wrong. Neither step needs to decrypt an envelope. Exercise rotation
and a restore with correct, missing and wrong keys before claiming recovery.
Pilot key retention and access controls are deployment work, not yet proven here.

Validate mandatory key configuration at startup and expose unhealthy readiness
for all reset requests if it is absent or malformed, before checking whether an
account exists. A key/DB/envelope failure that occurs only while processing a
known account must not produce a distinguishable response from an otherwise
equivalent unknown-account request. For failures after account lookup, return
the same generic acknowledgment with no assertion that a delivery was created;
record a sanitized operational failure separately instead of treating the
failed transaction as a successful delivery. For shared pre-lookup health or
infrastructure failures, an unavailable response may be used only if it is
independent of account existence. Public status, body and relevant timing
behavior require fault-injection verification, not just a comparison of normal
known/unknown acknowledgments. Operational signals must not enumerate accounts.

The ciphertext reference must expire no later than its matching reset token.
After expiry or a definitely completed delivery, remove protected ciphertext
and retain only the minimal notification/attempt history required for audit.
For UNKNOWN or crash-left PENDING, preserve the unresolved state for operator
review; expired ciphertext is not a reason to retry. Never claim email was sent
from the existence of an envelope or a queued delivery command.

## Restore quarantine and reconciliation

A database backup is only a snapshot: a delivery shown as unclaimed or FAILED
at its recovery point may have been accepted by SMTP, retried, consumed or
otherwise changed after that point. Restoring its old state and resuming the
worker can therefore send a duplicate or resurrect a previously consumed reset
token. The restored database alone cannot establish what happened later, and an
old FAILED or PENDING status is not proof that no message was sent.

Before either the API or sender accepts traffic after a point-in-time restore,
the recovery procedure must activate a durable restore barrier and quarantine
**all restored reset delivery commands**, including apparently unclaimed and
definitively FAILED entries. Existing terminal/history values remain available
for investigation, but no restored entry becomes dispatchable merely because
its snapshot says FAILED, PENDING or unclaimed. In the same fail-closed recovery
boundary, invalidate all reset tokens present in the restored snapshot so an
already-consumed post-backup token cannot become usable again. User-facing
recovery is a new reset request only after the barrier and service readiness
checks complete; new requests get new identities and follow the normal policy.
Quarantine and invalidation operate on restored state without decrypting any
envelope or needing the previous key. Missing, wrong or unauthenticatable key
material must never bypass, postpone or undo this barrier; retain blocked state
and report a sanitized recovery error until normal readiness is restored.
Without an independently durable lifetime nonce ledger, provision a fresh
dedicated write-key epoch before accepting new reset requests after restore.
Do not resume encryption under the restored key based on the rolled-back count
or nonce rows; keep any older read-only versions only for controlled review.
Do not expose restored reset traffic until the barrier is durably committed and
verified; a crash during recovery must leave processing blocked.

An operator may reconcile historical delivery outcomes only using independent
evidence and an explicit, recorded decision; the restored database alone and a
missing snapshot record do not prove no SMTP acceptance. When independent
evidence is incomplete, retain an unknown outcome and do not automatically
resend. The independent evidence and operator record must not contain reset
tokens or recipient data. Messages created after the recovery point may be
absent from the restored database entirely; this procedure cannot reconstruct
them or claim zero delivery loss from the old snapshot. RPO and the handling of
those missing requests remain explicit recovery acceptance decisions.

## Implementation slices and ownership

The following is a proposed coordinated change; migrations and shared seams
belong to the integration owner and require review before deployment:

1. **Persistence:** `packages/merchant-db/src/schema.ts` and a new merchant
   migration add an auth-specific reset notification/delivery, attempt and
   restricted envelope reference without inventing an order ID. Enforce unique
   logical notification, nonce and unresolved attempt constraints, TTL and
   minimal grants. Update migration metadata, package README and migration
   fresh/upgrade/rollback and grants checks. Do not grant extractor access.
2. **Issuer:** `apps/merchant-api/src/modules/identity/identity-auth.service.ts`
   replaces the direct SMTP call with the atomic reset/audit/notification write.
   An identity-local envelope helper uses `node:crypto` and a dedicated key
   provider. `tests/integration/m1-identity/run.mjs` verifies generic response,
   digest/single use, rollback and no raw token in the durable command/audit.
3. **Delivery:** `apps/merchant-worker/src/jobs.service.ts` gains a scoped auth
   delivery path alongside the order path; reuse the existing SMTP outcome and
   deterministic notification-ID conventions without including secret data in
   the common order payload. Add worker unit and isolated integration coverage
   for concurrency, retries and ambiguous SMTP. Preserve existing order delivery.
4. **Configuration and recovery:** `infra/apphost/apphost.mts` wires the
   dedicated key only to issuer and sender; the pilot launcher and
   `docs/runbooks/recovery.md` define provisioning, key-version retention and
   restore without storing key bytes in Git or database archives. Existing
   pilot volumes and recovery keys must not be modified for a fixture.

Key access, database roles and the treatment of ciphertext in archived
backups are security-sensitive. The default above is a concrete review
candidate, not evidence that the current implementation meets S11.

## Proposed delivery seam to review

1. Commit the reset digest, critical audit, logical notification identity and
   reset-delivery work atomically. Treat any external-secret creation/commit
   gap explicitly; do not acknowledge a durable job that cannot be resolved.
   Preserve generic public responses and do not roll back a committed reset
   request merely because later email delivery fails.
2. Extend or isolate the worker's notification seam for auth events rather
   than fabricating an order. Resolve the active recipient through a scoped
   lookup at send time. Use the persisted notification ID for a deterministic
   Message-ID, and never include the token or its digest in that ID.
3. Persist an attempt as PENDING before SMTP. Finalize SENT only after definite
   acceptance; record a definitive pre-acceptance failure as FAILED. If DATA
   may have been accepted but acknowledgment is lost, record UNKNOWN and do not
   retry automatically. A crash leaving PENDING requires reconciliation rather
   than an automatic resend; only a definitive FAILED attempt can retry with
   the same notification identity. Enforce the rule transactionally under
   concurrent workers and across restart.
4. Expire or remove protected delivery material promptly once it is no longer
   needed or the link has expired, without removing required audit/history.
   Define how key versions and pending records behave across restart, rotation,
   backup/restore, missing keys, account lock/disable and a second reset request.
   Fail closed on missing or invalid key material and avoid leaking account
   existence through public status, response content or failure handling.

The integration owner must coordinate the shared migrations, worker, AppHost
secret configuration and recovery behavior. This note proposes a default for
review and does not authorize a product-spec change.

## Verification required

- Migration fresh/upgrade/rollback, restrictive grants and no raw reset token,
  recipient or body in common outbox, audit, logs, traces or analytics.
- Known/unknown reset requests receive the same safe acknowledgment; one-use
  expiry and account/session revocation continue to work.
- Fault-injected SMTP before DATA is FAILED and can retry with the same
  Message-ID; lost acknowledgment after DATA is UNKNOWN and is not resent.
  Kill/restart around claim, PENDING, send and finalization; concurrent workers
  must not duplicate the logical notification or send an unresolved attempt.
- Test key loss, wrong key/version, rotation, expiry, disabled account,
  secret cleanup and backup/restore. Prove old pending work is neither sent
  with a wrong token nor retried after an uncertain outcome.
- Exercise nonce collisions, invocation quotas, failed transactions, row
  deletion and restore of an older snapshot. Verify the writer fails closed
  when its lifetime accounting is uncertain, and cannot reuse a prior key
  epoch after restore without independently durable accounting.
- Fault-inject missing/invalid key and envelope/DB failures for known and unknown
  accounts; compare public status, body and relevant timing, and verify the
  readiness/operational signal does not enumerate an account or claim delivery.
- Take a database backup before dispatch, allow SMTP to accept the reset email,
  then restore the pre-send backup. Before any API or worker access, verify the
  restore barrier invalidates the old token and prevents any automatic resend,
  including entries that appear unclaimed or FAILED. Repeat with a token used
  after backup, a crash during barrier creation, missing external evidence and
  an explicitly reviewed outcome. Confirm that no assertion relies solely on
  the restored database to infer later SMTP activity.
- Repeat the restore with the previous envelope key absent and with a wrong
  key, including a token consumed after backup. Quarantine and invalidation must
  complete without decryption; the token must remain unusable and no restored
  delivery may be sent. Contrast ordinary operation: key failure alone does not
  invalidate unrelated active reset verification digests.
- Use disposable PostgreSQL/Redis/Mailpit and synthetic accounts for end-to-end
  evidence, including a redacted log scan. No live SMTP or pilot data is needed.

No implementation or tests were run for this design note.
