#!/usr/bin/env python3
"""Disposable, loopback-only protected Metabase + PostgreSQL security spike."""

from __future__ import annotations

import json
import secrets
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

IMAGE = "metabase/metabase:v0.65.6"
IMAGE_DIGEST = "sha256:21a0c25c12a9d6334c9efb3d74db9973707baaf543ae6abb43bd6d42818e01af"
LOCK = json.loads(
    (Path(__file__).resolve().parents[4] / "infra/versions.lock.json").read_text(
        encoding="utf-8"
    )
)
pg = LOCK["images"]["postgres"]
PG_IMAGE = f"{pg['repository']}:{pg['tag']}@{pg['digest']}"


def docker(*args: str, input: str | None = None, capture: bool = True) -> str:
    result = subprocess.run(
        ["docker", *args],
        input=input,
        text=True,
        stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
        stderr=subprocess.PIPE if capture else subprocess.DEVNULL,
        check=False,
        timeout=180,
    )
    if result.returncode:
        raise RuntimeError(
            f"docker command failed ({args[0]}): {result.stderr[-1000:] if capture else 'see Docker'}"
        )
    return result.stdout.strip() if capture else ""


def secret() -> str:
    return secrets.token_urlsafe(32)


def env_file(directory: Path, name: str, values: dict[str, str]) -> Path:
    path = directory / name
    path.write_text(
        "".join(f"{key}={value}\n" for key, value in values.items()), encoding="utf-8"
    )
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return path


def request(
    base: str,
    path: str,
    *,
    method: str = "GET",
    body: object = None,
    token: str | None = None,
    expect_error: bool = False,
) -> tuple[int, object]:
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-Metabase-Session"] = token
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            status, content = response.status, response.read()
    except urllib.error.HTTPError as exc:
        status, content = exc.code, exc.read()
    except Exception as exc:
        if expect_error:
            return 0, str(exc)
        raise
    try:
        parsed = json.loads(content) if content else None
    except (ValueError, UnicodeDecodeError):
        parsed = content.decode(errors="replace")
    if expect_error:
        return status, parsed
    if not 200 <= status < 300:
        raise RuntimeError(f"Metabase {method} {path} returned HTTP {status}")
    return status, parsed


def wait_http(url: str, timeout: int = 180) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=3):
                return
        except Exception:
            time.sleep(2)
    raise RuntimeError("service did not become ready before timeout")


def main() -> None:
    suffix = uuid.uuid4().hex[:12]
    names = {
        key: f"sp05-{key}-{suffix}"
        for key in ("net", "source", "meta", "mb", "srcvol", "metavol")
    }
    resources = {"network": names["net"], "containers": [], "volumes": []}
    temp = Path(tempfile.mkdtemp(prefix="sp05-metabase-"))
    host_port = None
    try:
        pinned_image = f"{IMAGE}@{IMAGE_DIGEST}"
        docker("image", "inspect", PG_IMAGE)
        inspect = json.loads(docker("image", "inspect", pinned_image))[0]
        digests = inspect.get("RepoDigests", [])
        if not any(item.endswith("@" + IMAGE_DIGEST) for item in digests):
            raise RuntimeError(f"official image tag digest mismatch: {digests}")
        print(f"Pinned image digest verified: {IMAGE_DIGEST}", flush=True)

        docker("network", "create", names["net"])
        source_admin, meta_admin = secret(), secret()
        bi_password, mb_password = secret(), secret()
        docker("volume", "create", names["srcvol"])
        docker("volume", "create", names["metavol"])
        resources["volumes"] += [names["srcvol"], names["metavol"]]
        docker(
            "run",
            "-d",
            "--pull=never",
            "--name",
            names["source"],
            "--network",
            names["net"],
            "--network-alias",
            "source",
            "--env-file",
            str(
                env_file(
                    temp,
                    "source.env",
                    {
                        "POSTGRES_USER": "postgres",
                        "POSTGRES_PASSWORD": source_admin,
                        "POSTGRES_DB": "warehouse",
                    },
                )
            ),
            "--mount",
            f"type=volume,src={names['srcvol']},dst=/var/lib/postgresql/data",
            PG_IMAGE,
        )
        resources["containers"].append(names["source"])
        docker(
            "run",
            "-d",
            "--name",
            names["meta"],
            "--pull=never",
            "--network",
            names["net"],
            "--network-alias",
            "metadata",
            "--env-file",
            str(
                env_file(
                    temp,
                    "meta.env",
                    {
                        "POSTGRES_USER": "postgres",
                        "POSTGRES_PASSWORD": meta_admin,
                        "POSTGRES_DB": "metabase",
                    },
                )
            ),
            "--mount",
            f"type=volume,src={names['metavol']},dst=/var/lib/postgresql/data",
            PG_IMAGE,
            "-c",
            "fsync=off",
            "-c",
            "synchronous_commit=off",
        )
        resources["containers"].append(names["meta"])
        for container in (names["source"], names["meta"]):
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline:
                probe = subprocess.run(
                    [
                        "docker",
                        "exec",
                        container,
                        "pg_isready",
                        "-h",
                        "127.0.0.1",
                        "-U",
                        "postgres",
                    ],
                    timeout=10,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                if probe.returncode == 0:
                    break
                time.sleep(2)
            else:
                raise RuntimeError("PostgreSQL did not become ready")

        sql = f"""CREATE ROLE bi_reader LOGIN PASSWORD '{bi_password}';
CREATE SCHEMA raw;
CREATE TABLE raw.customer_pii(email text NOT NULL);
INSERT INTO raw.customer_pii VALUES ('synthetic@example.invalid');
CREATE TABLE raw.orders(id integer NOT NULL, total_cents integer NOT NULL);
INSERT INTO raw.orders VALUES (7, 1250);
CREATE SCHEMA published;
CREATE VIEW published.daily_sales AS SELECT count(*)::integer AS order_count, sum(total_cents)::integer AS total_cents FROM raw.orders;
REVOKE ALL ON SCHEMA raw FROM PUBLIC, bi_reader;
REVOKE ALL ON ALL TABLES IN SCHEMA raw FROM PUBLIC, bi_reader;
REVOKE ALL ON SCHEMA published FROM PUBLIC;
GRANT CONNECT ON DATABASE warehouse TO bi_reader;
GRANT USAGE ON SCHEMA published TO bi_reader;
GRANT SELECT ON published.daily_sales TO bi_reader;
"""
        docker(
            "exec",
            "-i",
            names["source"],
            "psql",
            "-U",
            "postgres",
            "-d",
            "warehouse",
            "-v",
            "ON_ERROR_STOP=1",
            input=sql,
        )
        pgpass = temp / "bi.pgpass"
        pgpass.write_text(
            f"127.0.0.1:5432:warehouse:bi_reader:{bi_password}\n", encoding="utf-8"
        )
        pgpass.chmod(0o600)
        docker("cp", str(pgpass), f"{names['source']}:/tmp/sp05-bi.pgpass")
        docker("exec", names["source"], "chmod", "600", "/tmp/sp05-bi.pgpass")
        role_probe = docker(
            "exec",
            "-e",
            "PGPASSFILE=/tmp/sp05-bi.pgpass",
            names["source"],
            "psql",
            "-h",
            "127.0.0.1",
            "-U",
            "bi_reader",
            "-d",
            "warehouse",
            "-At",
            "-c",
            "SELECT order_count || ':' || total_cents FROM published.daily_sales",
        )
        if role_probe != "1:1250":
            raise RuntimeError("BI role could not read expected published fixture")
        denied = subprocess.run(
            [
                "docker",
                "exec",
                "-e",
                "PGPASSFILE=/tmp/sp05-bi.pgpass",
                names["source"],
                "psql",
                "-h",
                "127.0.0.1",
                "-U",
                "bi_reader",
                "-d",
                "warehouse",
                "-v",
                "ON_ERROR_STOP=1",
                "-c",
                "SELECT * FROM raw.customer_pii",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if denied.returncode == 0:
            raise RuntimeError("BI role unexpectedly read raw PII schema")
        print(
            "BI source role: published view readable; raw/PII schema denied", flush=True
        )

        docker(
            "run",
            "-d",
            "--pull=never",
            "--name",
            names["mb"],
            "--network",
            names["net"],
            "--network-alias",
            "metabase",
            "-p",
            "127.0.0.1::3000",
            "--env-file",
            str(
                env_file(
                    temp,
                    "metabase.env",
                    {
                        "MB_DB_TYPE": "postgres",
                        "MB_DB_HOST": "metadata",
                        "MB_DB_PORT": "5432",
                        "MB_DB_DBNAME": "metabase",
                        "MB_DB_USER": "postgres",
                        "MB_DB_PASS": meta_admin,
                        "MB_ENABLE_PUBLIC_SHARING": "false",
                        "MB_ENABLE_EMBEDDING": "false",
                        "MB_LOAD_SAMPLE_CONTENT": "false",
                        "MB_ANON_TRACKING_ENABLED": "false",
                        "MB_SESSION_SECRET_KEY": secret(),
                    },
                )
            ),
            pinned_image,
        )
        resources["containers"].append(names["mb"])
        published = docker("port", names["mb"], "3000/tcp")
        if not published.startswith("127.0.0.1:"):
            raise RuntimeError("Metabase requires a loopback-only published port")
        host_port = int(published.rsplit(":", 1)[1])
        base = f"http://127.0.0.1:{host_port}"
        wait_http(base + "/api/health", 300)
        _, props = request(base, "/api/session/properties")
        setup_token = props.get("setup-token") if isinstance(props, dict) else None
        if not setup_token:
            raise RuntimeError("Metabase setup token unavailable")
        setup = {
            "token": setup_token,
            "user": {
                "first_name": "Local",
                "last_name": "Operator",
                "email": "operator@example.invalid",
                "password": mb_password,
            },
            "prefs": {
                "site_name": "SP-05 disposable protected BI",
                "site_locale": "en",
            },
        }
        request(base, "/api/setup", method="POST", body=setup)
        _, session = request(
            base,
            "/api/session",
            method="POST",
            body={"username": "operator@example.invalid", "password": mb_password},
        )
        session_id = session.get("id") if isinstance(session, dict) else None
        if not session_id:
            raise RuntimeError("Metabase local authentication did not return a session")
        _, registered = request(
            base,
            "/api/database",
            method="POST",
            token=session_id,
            body={
                "engine": "postgres",
                "name": "published-fixture",
                "details": {
                    "host": "source",
                    "port": 5432,
                    "dbname": "warehouse",
                    "user": "bi_reader",
                    "password": bi_password,
                    "ssl": False,
                },
                "is_on_demand": False,
                "is_full_sync": False,
            },
        )
        database_id = registered["id"]
        _, result = request(
            base,
            "/api/dataset",
            method="POST",
            token=session_id,
            body={
                "database": database_id,
                "type": "native",
                "native": {
                    "query": "SELECT order_count, total_cents FROM published.daily_sales"
                },
                "parameters": [],
            },
        )
        rows = (
            result.get("data", {}).get("rows", []) if isinstance(result, dict) else []
        )
        if rows != [[1, 1250]]:
            raise RuntimeError(
                f"authenticated Metabase query returned unexpected data: {rows}"
            )
        status, _ = request(
            base,
            "/api/dataset",
            method="POST",
            body={
                "database": database_id,
                "type": "native",
                "native": {"query": "SELECT * FROM published.daily_sales"},
                "parameters": [],
            },
            expect_error=True,
        )
        if status not in (401, 403):
            raise RuntimeError(
                f"anonymous Metabase query was not rejected (HTTP {status})"
            )
        _, group = request(
            base, "/api/permissions/group", method="POST", token=session_id,
            body={"name": "SP-05 analysts"},
        )
        analyst_password = secret()
        _, analyst = request(
            base, "/api/user", method="POST", token=session_id,
            body={"first_name": "Local", "last_name": "Analyst",
                  "email": "analyst@example.invalid", "password": analyst_password},
        )
        request(
            base, "/api/permissions/membership", method="POST", token=session_id,
            body={"group_id": group["id"], "user_id": analyst["id"]},
        )
        _, analyst_session = request(
            base, "/api/session", method="POST",
            body={"username": "analyst@example.invalid", "password": analyst_password},
        )
        analyst_token = analyst_session["id"]
        _, collection = request(
            base, "/api/collection", method="POST", token=session_id,
            body={"name": "SP-05 restricted"},
        )
        _, graph = request(base, "/api/collection/graph", token=session_id)
        _, groups = request(base, "/api/permissions/group", token=session_id)
        all_users = next(g for g in groups if g["name"] == "All Users")
        collection_id = str(collection["id"])
        graph["groups"][str(all_users["id"])][collection_id] = "none"
        graph["groups"].setdefault(str(group["id"]), {})[collection_id] = "read"
        request(base, "/api/collection/graph", method="PUT", token=session_id, body=graph)
        _, card = request(
            base,
            "/api/card",
            method="POST",
            token=session_id,
            body={
                "name": "Protected fixture",
                "display": "table",
                "collection_id": collection["id"],
                "type": "question",
                "visualization_settings": {},
                "dataset_query": {
                    "database": database_id,
                    "type": "native",
                    "native": {"query": "SELECT * FROM published.daily_sales"},
                },
            },
        )
        status, sharing_denial = request(
            base,
            f"/api/card/{card['id']}/public_link",
            method="POST",
            token=session_id,
            expect_error=True,
        )
        if (
            status not in (400, 403)
            or "public sharing" not in json.dumps(sharing_denial).lower()
        ):
            raise RuntimeError(
                f"Expected Metabase to deny public link creation (HTTP {status})"
            )
        request(base, f"/api/card/{card['id']}", token=analyst_token)
        _, memberships = request(base, "/api/permissions/membership", token=session_id)
        membership = next(
            m for m in memberships[str(analyst["id"])] if m["group_id"] == group["id"]
        )
        request(
            base, f"/api/permissions/membership/{membership['membership_id']}",
            method="DELETE", token=session_id,
        )
        status, _ = request(
            base, f"/api/card/{card['id']}", token=analyst_token, expect_error=True,
        )
        if status not in (403, 404):
            raise RuntimeError(f"revoked analyst could still access card (HTTP {status})")
        request(base, f"/api/card/{card['id']}", token=session_id)
        print("Metabase operator group: restricted card allowed, then denied on same session after membership removal; admin retained access", flush=True)
        status, denied_raw = request(
            base,
            "/api/dataset",
            method="POST",
            token=session_id,
            body={
                "database": database_id,
                "type": "native",
                "native": {"query": "SELECT * FROM raw.customer_pii"},
                "parameters": [],
            },
            expect_error=True,
        )
        if isinstance(denied_raw, dict) and denied_raw.get("data", {}).get("rows"):
            raise RuntimeError("Metabase returned unauthorized raw rows")
        if status == 200 and (
            not isinstance(denied_raw, dict) or denied_raw.get("status") != "failed"
        ):
            raise RuntimeError("Metabase did not fail the authenticated raw query")
        print(
            "Metabase: authenticated published query passed; raw/PII and anonymous queries denied; public sharing disabled",
            flush=True,
        )
        docker(
            "exec", "-i", names["source"], "psql", "-U", "postgres", "-d",
            "warehouse", "-v", "ON_ERROR_STOP=1",
            input="REVOKE SELECT ON published.daily_sales FROM bi_reader;",
        )
        status, revoked = request(
            base, "/api/dataset", method="POST", token=session_id,
            body={"database": database_id, "type": "native",
                  "native": {"query": "SELECT order_count, total_cents FROM published.daily_sales"},
                  "parameters": []},
            expect_error=True,
        )
        if (
            status not in (200, 400)
            or not isinstance(revoked, dict)
            or (status == 200 and revoked.get("status") != "failed")
            or revoked.get("data", {}).get("rows")
            or "permission denied" not in json.dumps(revoked).lower()
        ):
            raise RuntimeError(f"revoked BI database role was not denied (HTTP {status})")
        request(base, "/api/health")
        print("BI database SELECT revoked: same Metabase session denied; Metabase health OK", flush=True)
        print(
            "LIMIT: merchant-app session/access revocation and two-version atomic publication/export are not exercised.",
            flush=True,
        )
    finally:
        for container in reversed(resources["containers"]):
            subprocess.run(
                ["docker", "rm", "-f", container],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        for volume in resources["volumes"]:
            subprocess.run(
                ["docker", "volume", "rm", "-f", volume],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        if resources["network"]:
            subprocess.run(
                ["docker", "network", "rm", resources["network"]],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        shutil.rmtree(temp, ignore_errors=True)
        if resources["containers"] or resources["volumes"] or resources["network"]:
            print(
                "Disposable containers, volumes, network and secret files cleaned up.",
                flush=True,
            )


if __name__ == "__main__":
    main()
