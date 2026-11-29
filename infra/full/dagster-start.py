"""Start one Dagster process using the shared PostgreSQL instance storage."""

import json
import os
import pathlib
import sys

home = pathlib.Path(os.environ["DAGSTER_HOME"])
home.mkdir(parents=True, exist_ok=True)
# JSON is valid YAML. Keep credentials in the environment, not the config file.
(home / "dagster.yaml").write_text(
    json.dumps({
        "storage": {"postgres": {"postgres_url": {"env": "DAGSTER_STORAGE_URL"}}},
        "telemetry": {"enabled": False},
        "retention": {
            kind: {"purge_after_days": {"skipped": 30, "success": 30, "failure": 30}}
            for kind in ("sensor", "schedule")
        },
    }),
    encoding="utf-8",
)
mode = sys.argv[1]
if mode == "code":
    command = ["dagster", "api", "grpc", "-h", "0.0.0.0", "-p", "4000", "-m", "mec_elt.definitions"]
elif mode in ("daemon", "web"):
    workspace = home / "workspace.yaml"
    workspace.write_text(
        json.dumps({"load_from": [{"grpc_server": {"host": os.environ["DAGSTER_CODE_HOST"], "port": int(os.environ["DAGSTER_CODE_PORT"]), "location_name": "mec_elt"}}]}),
        encoding="utf-8",
    )
    command = (["dagster-daemon", "run"] if mode == "daemon" else ["dagster-webserver", "-h", "0.0.0.0", "-p", "3000"]) + ["-w", str(workspace)]
else:
    raise SystemExit("Unknown Dagster process")
os.chdir('/workspace/data')
os.execvp(command[0], command)
