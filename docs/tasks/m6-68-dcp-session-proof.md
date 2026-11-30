# M6 #68: Session-bound DCP tunnel ownership proposal

Status: design only. Keep the existing fail-closed guard; this proposal does not establish ownership of the tunnel or retained volume from the previous Full run. It has not been validated against a live session. Do not use image name, tag, digest, Docker labels, or an observed creator PID alone as proof of ownership.

## Candidate proof chain

1. Acquire the worktree recovery lock and arrange a cooperative exclusive Docker/Aspire window; the lock is not daemon-wide. Record the complete baseline of Docker container IDs and volume names. Bind the launched AppHost to its process ID **and creation time**, exact executable and expected worktree. Require a single matching session and keep its identity stable throughout capture and stop.
2. Before stopping, identify the exact DCP API server started for that session using independently verified process identity, executable/version, monitor relationship and its kubeconfig path. Aspire's `DcpHost` passes `--monitor` and a per-session kubeconfig to `start-apiserver`; the monitor PID must be proven to refer to this AppHost/session, not assumed from a PID or filename. Detached processes and PID reuse make parent PID alone insufficient. If the relationship or unique config cannot be established, stop and retain resources.
3. Through that exact session's authenticated local DCP endpoint, query the cluster-scoped `containernetworktunnelproxies` and namespaced `physicalcontainers`. Correlate the tunnel UID, physical-container owner name and namespace annotations, physical container status ID, and tunnel `status.clientProxyContainerId` to one exact Docker container ID. Verify the network/session graph and compare all new Docker IDs against the known resource graph; reject ambiguous, absent, duplicate or unexplained objects. Take a fresh process/session and Docker snapshot before any cleanup to detect replacement or changes.
4. Only proceed through the already authorized Aspire session lifecycle if the whole chain and existing volume checks pass. The DCP graph does not independently prove an anonymous or named volume belongs to this run. Preserve unknown containers, volumes and the lock on any uncertainty. This proposal does not authorize deletion.

The DCP v0.26.6 controller creates a physical container for the tunnel, assigns owner annotations, and propagates its container ID to tunnel status. Those source relationships are a candidate seam, not proof that the API, resource versions, fields or lifecycle are available and stable in the installed runtime. Confirm the actual bundled DCP version and behavior before implementation.

## Credential and API boundary

Treat the kubeconfig and its referenced files as secrets: they may contain bearer tokens or client certificates and private keys. Read only the uniquely identified session's config into private memory; do not print it, full process command lines, raw API payloads, auth headers, or credential-bearing errors. Emit only sanitized reason codes and nonsecret identity evidence. Protect against config replacement and symlink/path substitution; enforce size limits, timeouts and a verified loopback TLS endpoint, reject redirects, insecure TLS and executable authentication plugins. Never search or select another session's kubeconfig as fallback. Limit requests to the required read-only resources and verify session identity again after the query. Absence of any required check must fail closed.

## `aspire ps` is not a read-only probe

In Aspire 13.6.5, `PsCommand` invokes `OrphanedAppHostCollector.CollectAsync`. The collector may request an orphaned AppHost to stop, force-kill its process tree if graceful shutdown fails, and remove its socket after exit. It does not directly issue Docker container or volume deletion, but stopping AppHost can indirectly cause DCP resource cleanup. Therefore do not use `aspire ps` as a harmless inventory operation, including before a baseline; coordinate its use explicitly. Earlier #65 snapshots were taken after `aspire ps`: they establish the state at snapshot time, not that no prior orphan cleanup occurred. There is no evidence that an orphan was collected in that run.

## Required negative tests before a live experiment

- Reject missing, multiple, stale or replaced session/process identities; PID reuse, mismatched monitor, executable, version, worktree or process start time; and missing or ambiguous kubeconfig.
- Reject replaced, symlinked, oversized or malformed config; non-loopback endpoint, invalid TLS, redirect, exec auth, failed authentication, timeout and partial responses. Assert logs and errors never contain credentials or raw config.
- Reject missing, duplicate, paginated or malformed DCP objects; mismatched UID, owner name/namespace, network, tunnel status ID or physical-container ID; and baseline IDs reported as new or new Docker IDs not explained by the graph.
- Reject a session or resource changing between capture and stop, unexpected concurrent runtime changes, inaccessible API, unknown volumes, and incomplete postflight. Verify these failures preserve the existing lock and uncertain resources; do not fall back to image or label heuristics.

Unit tests should use synthetic process/config/API/Docker snapshots and mock the transport. A separately coordinated live experiment is still needed to prove the exact process-to-session binding, API access and actual resource shape; no such session was created for this proposal. This does not establish Full success, NFR-09/AT-14 or owner acceptance.

## Source references

- [Aspire 13.6.5 DcpHost startup](https://github.com/microsoft/aspire/blob/v13.6.5/src/Aspire.Hosting/Dcp/DcpHost.cs#L266-L304) and [session paths](https://github.com/microsoft/aspire/blob/v13.6.5/src/Aspire.Hosting/Dcp/Locations.cs#L18-L29).
- [Aspire 13.6.5 ps](https://github.com/microsoft/aspire/blob/v13.6.5/src/Aspire.Cli/Commands/PsCommand.cs#L102-L110), [orphan collector](https://github.com/microsoft/aspire/blob/v13.6.5/src/Aspire.Cli/Backchannel/OrphanedAppHostCollector.cs#L20-L101), and [shutdown implementation](https://github.com/microsoft/aspire/blob/v13.6.5/src/Aspire.Cli/Processes/ProcessTreeGracefulShutdownService.cs#L39-L104).
- [DCP v0.26.6 tunnel API](https://github.com/microsoft/dcp/blob/v0.26.6/api/v1/container_network_tunnel_proxy_types.go#L150-L212), [physical-container creation](https://github.com/microsoft/dcp/blob/v0.26.6/controllers/container_network_tunnel_proxy_controller.go#L1019-L1095), and [status propagation](https://github.com/microsoft/dcp/blob/v0.26.6/controllers/container_network_tunnel_proxy_controller.go#L1211-L1304).
