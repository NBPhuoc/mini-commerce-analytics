# G3-E · Minimal Aspire OTLP trace acceptance

Issue [#4](https://github.com/NBPhuoc/mini-commerce-analytics/issues/4). Exclusive write scope `apps/merchant-api/**`.

Add real minimal Merchant API OTLP tracer and redaction test based on SC02/05. Use standard Aspire OTEL_EXPORTER_OTLP_ENDPOINT and auth headers via .withOtlpExporter parent wiring, default graceful with no collector. Verify real endpoint/health span delivered to disposable local OTLP capture and prove synthetic auth header/sensitive query absent. Never log secrets; avoid app business code. If npm dependencies needed changes only API package.json and temporary worktree lock; root lock owner integrates. Validate Node 24 Nest production entrypoint and local test. Report exact evidence and helper test path, no external CI pushes.
