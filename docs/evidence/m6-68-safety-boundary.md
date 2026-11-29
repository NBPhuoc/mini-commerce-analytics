# Issue #68 · safe session boundary

The Full runner currently has no verified read-only Aspire session inventory or
session-bound stop operation. Aspire CLI 13.6.5 `ps` runs orphan collection;
`stop --apphost` resolves by AppHost path, not the PID/start-time captured from
the detached launch. Consequently, this runner now refuses session inventory
before creating fixture resources. It does not invoke `aspire ps` or `aspire
stop`; no live Full run is authorized by this change.

The DCP `tunnel-proxy` remains outside the declared Aspire graph. Existing graph
capture rejects any newly observed container that cannot be represented and
verified, including an unlabeled tunnel. Unknown, spoofed, replaced, or
incomplete resources must remain untouched. The worktree lock does not enforce
Docker-daemon exclusivity; any before/after Docker inventory assumes an
independently coordinated exclusive window and is not ownership proof by
itself.

The retained RustFS volume's independent token was not recorded. Docker volume
name and metadata do not prove immutable identity or contents. The volume and
worktree lock must remain preserved; no recovery/removal procedure is safe on
the available evidence. A native handle-bound inventory and a session-bound
stop operation need independent implementation and replacement/cancellation
verification before the runner can be re-enabled. This evidence does not close
issue #68 or establish M6 acceptance.
