# Issue #30: reset response fault and timing probe

The local change on top of `7e3054a` preserves the generic reset response when
an existing account's transaction or SMTP URL/send fails, emits a fixed
non-PII operational signal, and does not send the reset email after an
unacknowledged transaction commit. A failed COMMIT response is not proof of a
rollback: the synthetic regression explicitly models a commit that took effect
before its acknowledgement was lost. A digest and audit may already exist;
the current request path cannot establish or replay the delivery outcome.

The focused privacy unit tests pass with mocked PostgreSQL and SMTP. They do
not prove live PostgreSQL rollback, Mailpit behavior, durable notification, or
timing safety. Shared lookup/rate-limit failures are outside the new catch and
continue to return an unavailable error. A failed operational log is best effort.

The separate diagnostic probe is intentionally excluded from the standard test
suite because it currently demonstrates a known acceptance gap:

```text
pnpm --filter @mec/merchant-api exec vitest run --config vitest.reset-timing.config.ts
```

With an explicitly held account-specific pool connection, the unknown-account
request completes while the known-account request remains pending. The same
occurs when an explicitly held SMTP send follows a committed transaction. Both
probe cases fail at that observation; the gate is released in cleanup and no
database, network, SMTP, or real credentials are used. This is a deterministic
causal demonstration, not a measurement of production response distributions.

Do not replace the probe with an arbitrary fixed sleep or a timeout that lets a
transaction continue after returning a response. A complete design needs an
account-independent, bounded admission/acknowledgment path and durable work,
with protected input, atomic audit, fault behavior and privacy reviewed against
S11 and S12. The proposed reset-delivery design in #66 is not implemented.
Issue #30 remains open.
