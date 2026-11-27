"""Best-effort, isolated telemetry for the extracted Dagster revision window."""

from __future__ import annotations

import logging
import os
import re
from threading import get_ident
from urllib.parse import urlsplit
from uuid import UUID

import psycopg
from opentelemetry.context import Context
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.trace import Link, SpanContext, TraceFlags

_TRACEPARENT = re.compile(r"00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})\Z")


def _link(value: str, revision: int) -> Link | None:
    match = _TRACEPARENT.fullmatch(value) if isinstance(value, str) else None
    if not match:
        return None
    trace_id, span_id, flags = (int(part, 16) for part in match.groups())
    if not trace_id or not span_id:
        return None
    return Link(
        SpanContext(trace_id, span_id, True, TraceFlags(flags)),
        attributes={"merchant.journal.revision": revision},
    )


def emit_snapshot_span(snapshot, dagster_run_id: str | None) -> None:
    """Send a bounded linked span; telemetry must never affect publication."""
    endpoint = os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT")
    dsn = os.getenv("MEC_ELT_TRACING_DSN")
    if not endpoint or not dsn:
        return
    try:
        parsed = urlsplit(endpoint)
        if (
            parsed.scheme not in ("http", "https")
            or not parsed.hostname
            or parsed.username
            or parsed.password
            or parsed.query
            or parsed.fragment
        ):
            return
        links = []
        try:
            with psycopg.connect(
                dsn,
                connect_timeout=2,
                options="-c statement_timeout=2000 -c lock_timeout=2000",
            ) as conn:
                rows = conn.execute(
                    "SELECT revision, traceparent FROM merchant.elt_order_trace_links(%s, %s, %s)",
                    (snapshot.since_revision or 0, snapshot.cutoff_revision, 100),
                ).fetchall()
                links = [
                    link
                    for revision, value in rows
                    if (link := _link(value, revision)) is not None
                ]
        except Exception:
            pass
        attributes = {
            "linked.order_trace_count": len(links),
            "merchant.journal.after_revision": snapshot.since_revision or 0,
            "merchant.journal.cutoff_revision": snapshot.cutoff_revision,
        }
        if dagster_run_id:
            try:
                attributes["dagster.run_id"] = str(UUID(dagster_run_id))
            except ValueError:
                pass
        provider = TracerProvider(resource=Resource({"service.name": "dagster-elt"}))
        provider.add_span_processor(
            SimpleSpanProcessor(
                OTLPSpanExporter(
                    endpoint=endpoint.rstrip("/") + "/v1/traces",
                    certificate_file=(
                        os.getenv("OTEL_EXPORTER_OTLP_TRACES_CERTIFICATE")
                        or os.getenv("OTEL_EXPORTER_OTLP_CERTIFICATE")
                        or os.getenv("SSL_CERT_FILE")
                    ),
                    timeout=2,
                )
            )
        )
        exporter_logger = logging.getLogger(
            "opentelemetry.exporter.otlp.proto.http.trace_exporter"
        )
        thread_id = get_ident()
        suppress_current_thread = lambda record: record.thread != thread_id
        exporter_logger.addFilter(suppress_current_thread)
        try:
            try:
                with provider.get_tracer("mec_elt").start_as_current_span(
                    "dagster.operational_pipeline.extract",
                    context=Context(),
                    links=links,
                    attributes=attributes,
                    record_exception=False,
                    set_status_on_exception=False,
                ):
                    pass
            finally:
                provider.shutdown()
        finally:
            exporter_logger.removeFilter(suppress_current_thread)
    except Exception:
        pass
