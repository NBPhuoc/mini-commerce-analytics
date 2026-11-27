from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import logging
from threading import Thread
from types import SimpleNamespace

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

from mec_elt import tracing


class Capture(BaseHTTPRequestHandler):
    requests = []

    def do_POST(self):
        self.requests.append((self.path, self.rfile.read(int(self.headers["Content-Length"]))))
        self.send_response(200)
        self.end_headers()

    def log_message(self, *args):
        pass


class Reject(BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(400, "synthetic-rejection-marker")
        self.end_headers()
        self.wfile.write(b"synthetic-rejection-marker")

    def log_message(self, *args):
        pass


def test_rejection_does_not_log_untrusted_exporter_failure(monkeypatch, caplog):
    server = ThreadingHTTPServer(("127.0.0.1", 0), Reject)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("MEC_ELT_TRACING_DSN", "dedicated")
    monkeypatch.setattr(tracing.psycopg, "connect", lambda *args, **kwargs: 1 / 0)
    try:
        with caplog.at_level(logging.WARNING):
            exporter = tracing.OTLPSpanExporter(
                endpoint=f"http://127.0.0.1:{server.server_port}/v1/traces", timeout=2
            )
            exporter.export([])
            exporter.shutdown()
            assert "synthetic-rejection-marker" in caplog.text
            caplog.clear()
            tracing.emit_snapshot_span(SimpleNamespace(since_revision=0, cutoff_revision=1), None)
            logging.getLogger("application").warning("application-log-visible")
            logging.getLogger("opentelemetry.exporter.otlp.proto.http.trace_exporter").warning(
                "exporter-log-visible-after-export"
            )
        assert "synthetic-rejection-marker" not in caplog.text
        assert "application-log-visible" in caplog.text
        assert "exporter-log-visible-after-export" in caplog.text
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_real_otlp_links_window_and_isolates_failures(monkeypatch, caplog):
    Capture.requests = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), Capture)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    parent = "00-11111111111111111111111111111111-2222222222222222-01"
    seen = []

    class Connection:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def execute(self, query, params):
            seen.append((query, params))
            return self

        def fetchall(self):
            return [
                (8, parent),
                (9, None),
                (10, parent.replace("1", "A")),
                (11, "00-" + "0" * 32 + "-" + "2" * 16 + "-01"),
            ]

    def connect(dsn, **kwargs):
        assert dsn == "dedicated"
        assert kwargs["connect_timeout"] == 2
        assert "statement_timeout=2000" in kwargs["options"]
        return Connection()

    try:
        monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", f"http://127.0.0.1:{server.server_port}")
        monkeypatch.setenv("MEC_ELT_TRACING_DSN", "dedicated")
        monkeypatch.setattr(tracing.psycopg, "connect", connect)
        snapshot = SimpleNamespace(since_revision=7, cutoff_revision=11)
        tracing.emit_snapshot_span(snapshot, "12345678-1234-1234-1234-123456789abc")
        assert seen == [
            (
                "SELECT revision, traceparent FROM merchant.elt_order_trace_links(%s, %s, %s)",
                (7, 11, 100),
            )
        ]
        path, body = Capture.requests.pop()
        assert path == "/v1/traces"
        request = ExportTraceServiceRequest.FromString(body)
        resource = request.resource_spans[0]
        assert {item.key: item.value.string_value for item in resource.resource.attributes}[
            "service.name"
        ] == "dagster-elt"
        span = resource.scope_spans[0].spans[0]
        assert span.name == "dagster.operational_pipeline.extract"
        assert {item.key: item.value.int_value for item in span.attributes}[
            "linked.order_trace_count"
        ] == 1
        assert len(span.links) == 1
        assert span.links[0].trace_id.hex() == "1" * 32
        assert span.links[0].span_id.hex() == "2" * 16
        assert tracing._link(parent, 8).context.trace_flags.sampled
        assert {item.key: item.value.int_value for item in span.links[0].attributes} == {
            "merchant.journal.revision": 8
        }
        attributes = {item.key: item.value.int_value for item in span.attributes}
        assert attributes["merchant.journal.after_revision"] == 7
        assert attributes["merchant.journal.cutoff_revision"] == 11
        assert span.links[0].flags & 0x300 == 0x300
        assert parent not in caplog.text

        def unavailable(*args, **kwargs):
            raise RuntimeError(parent)

        monkeypatch.setattr(tracing.psycopg, "connect", unavailable)
        tracing.emit_snapshot_span(snapshot, None)
        request = ExportTraceServiceRequest.FromString(Capture.requests.pop()[1])
        assert not request.resource_spans[0].scope_spans[0].spans[0].links
        assert parent not in caplog.text
        monkeypatch.setattr(tracing, "OTLPSpanExporter", unavailable)
        tracing.emit_snapshot_span(snapshot, None)
        assert parent not in caplog.text
        monkeypatch.delenv("MEC_ELT_TRACING_DSN")
        tracing.emit_snapshot_span(snapshot, None)
        assert not Capture.requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
