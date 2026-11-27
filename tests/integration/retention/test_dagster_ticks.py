"""Isolated Dagster tick policy and storage exercise; no Aspire graph is used."""

import json
import os
import runpy
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from dagster import DagsterInstance
from dagster._core.definitions.run_request import InstigatorType
from dagster._core.scheduler.instigation import TickData, TickStatus
from dagster_shared.error import SerializableErrorInfo


class TestDagsterTickRetention(unittest.TestCase):
    def test_config_survives_restart_and_purges_only_expired_finished_ticks(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            start = Path(__file__).resolve().parents[3] / "infra/full/dagster-start.py"
            with (
                patch.dict(os.environ, {"DAGSTER_HOME": directory}),
                patch.object(sys, "argv", [str(start), "code"]),
                patch("os.chdir"),
                patch("os.execvp"),
            ):
                runpy.run_path(str(start))
            config_path = home / "dagster.yaml"
            config = json.loads(config_path.read_text(encoding="utf-8"))
            # Exercise the same retention settings with isolated SQLite instead of pilot PostgreSQL.
            config["storage"] = {"sqlite": {"base_dir": directory}}
            config_path.write_text(json.dumps(config), encoding="utf-8")
            now = 1_800_000_000.0
            failure = SerializableErrorInfo("synthetic failure", [], "SyntheticError")
            with DagsterInstance.from_config(directory) as instance:
                for kind in (InstigatorType.SENSOR, InstigatorType.SCHEDULE):
                    origin, selector = f"fixture-{kind.value}", f"selector-{kind.value}"
                    settings = instance.get_tick_retention_settings(kind)
                    finished_statuses = (
                        TickStatus.SKIPPED,
                        TickStatus.SUCCESS,
                        TickStatus.FAILURE,
                    )
                    for status in finished_statuses:
                        self.assertEqual(settings[status], 30)
                    self.assertEqual(settings[TickStatus.STARTED], -1)
                    for status, age in (
                        *((status, 31) for status in finished_statuses),
                        *((status, 30) for status in finished_statuses),
                        *((status, 29) for status in finished_statuses),
                        (TickStatus.STARTED, 31),
                    ):
                        instance.create_tick(
                            TickData(
                                instigator_origin_id=origin,
                                instigator_name="fixture",
                                instigator_type=kind,
                                status=status,
                                timestamp=now - age * 86400,
                                selector_id=selector,
                                run_ids=["synthetic-run"] if status == TickStatus.SUCCESS else [],
                                error=failure if status == TickStatus.FAILURE else None,
                            )
                        )
                    instance.create_tick(
                        TickData(
                            instigator_origin_id=origin,
                            instigator_name="foreign fixture",
                            instigator_type=kind,
                            status=TickStatus.FAILURE,
                            timestamp=now - 31 * 86400,
                            selector_id=f"foreign-{selector}",
                            error=failure,
                        )
                    )
            with DagsterInstance.from_config(directory) as instance:
                for kind in (InstigatorType.SENSOR, InstigatorType.SCHEDULE):
                    origin, selector = f"fixture-{kind.value}", f"selector-{kind.value}"
                    settings = instance.get_tick_retention_settings(kind)
                    statuses = [status for status, days in settings.items() if days == 30]
                    instance.purge_ticks(
                        origin,
                        selector,
                        before=now - 30 * 86400,
                        tick_statuses=statuses,
                    )
                    retained = instance.get_ticks(origin, selector)
                    self.assertEqual(
                        sum(tick.timestamp < now - 30 * 86400 for tick in retained),
                        1,
                    )
                    self.assertEqual(
                        sum(tick.timestamp == now - 30 * 86400 for tick in retained),
                        3,
                    )
                    self.assertEqual(len(retained), 7)
                    self.assertTrue(any(tick.status == TickStatus.STARTED for tick in retained))
                    self.assertEqual(
                        len(instance.get_ticks(origin, f"foreign-{selector}")),
                        1,
                    )


if __name__ == "__main__":
    unittest.main()
