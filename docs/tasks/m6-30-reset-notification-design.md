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

| Option | Benefits | Decisions and failure boundaries |
| --- | --- | --- |
| External expiring secret reference | Keeps token material outside the general outbox; a worker resolves an opaque, short-lived reference. | No compatible secret service is established in the repo. Availability, deletion, ACLs, recovery and atomicity between the database commit and secret creation must be specified. |
| Encrypted token envelope | An authenticated ciphertext and key version can be persisted in a restricted reset-delivery record; a fresh random nonce and associated data bind notification, account and expiry. | API and sender need narrowly scoped key access. Key provisioning, rotation, restore and envelope expiry/deletion must be established. The database, logs, general outbox, analytics and backups must never contain the raw token. |
| Keyed deterministic derivation | An opaque random reset-delivery ID plus a versioned dedicated key can derive the token reproducibly without persisting the raw token; only its verification digest and non-secret reference are stored. | This needs a reviewed derivation protocol and domain separation, key access for the issuer and sender, version retention across pending deliveries, rotation and restore rules. Anyone with the key and reference can derive an active link; do not reuse the JWT signing key. |

These are design candidates, not an accepted implementation. In every option,
the existing 30-minute expiration and single-use digest check remain authoritative;
the sender must not produce a usable link after expiry or for an ineligible account.
The secret reference is not a contact address and must not appear in output,
telemetry or analytics. Separate privileges must prevent extractors, unrelated
services and ordinary interactive roles from reading reset delivery secrets.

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
secret configuration and recovery behavior. This note does not select a secret
store, key policy or authorize a product-spec change.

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
- Use disposable PostgreSQL/Redis/Mailpit and synthetic accounts for end-to-end
  evidence, including a redacted log scan. No live SMTP or pilot data is needed.

No implementation or tests were run for this design note.
