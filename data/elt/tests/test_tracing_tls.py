"""Exercise the pinned OTLP exporter against an isolated TLS collector."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import logging
import shutil
import ssl
import subprocess
from threading import Thread
from types import SimpleNamespace

import pytest
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

from mec_elt import tracing


def test_otlp_requires_trusted_ca_and_exports_without_secrets(tmp_path, monkeypatch, caplog):
    openssl = shutil.which("openssl")
    if not openssl:
        pytest.skip("openssl is required to create the temporary test certificate")
    cert, key = tmp_path / "cert.pem", tmp_path / "key.pem"
    subprocess.run(
        [
            openssl,
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-keyout",
            str(key),
            "-out",
            str(cert),
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=DNS:localhost",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    bodies = []

    class Collector(BaseHTTPRequestHandler):
        def do_POST(self):
            bodies.append(self.rfile.read(int(self.headers["Content-Length"])))
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Collector)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        for name in (
            "OTEL_EXPORTER_OTLP_TRACES_CERTIFICATE",
            "OTEL_EXPORTER_OTLP_CERTIFICATE",
            "SSL_CERT_FILE",
            "REQUESTS_CA_BUNDLE",
            "CURL_CA_BUNDLE",
        ):
            monkeypatch.delenv(name, raising=False)
        monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", f"https://localhost:{server.server_port}")
        monkeypatch.setenv("MEC_ELT_TRACING_DSN", "synthetic-private-connection")
        monkeypatch.setattr(tracing.psycopg, "connect", lambda *args, **kwargs: 1 / 0)
        snapshot = SimpleNamespace(since_revision=3, cutoff_revision=5)
        with caplog.at_level(logging.WARNING):
            tracing.emit_snapshot_span(snapshot, None)
            assert not bodies
            monkeypatch.setenv("SSL_CERT_FILE", str(cert))
            tracing.emit_snapshot_span(snapshot, None)
        assert len(bodies) == 1
        span = (
            ExportTraceServiceRequest.FromString(bodies[0])
            .resource_spans[0]
            .scope_spans[0]
            .spans[0]
        )
        assert span.name == "dagster.operational_pipeline.extract"
        assert b"synthetic-private-connection" not in bodies[0]
        assert "synthetic-private-connection" not in caplog.text
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
