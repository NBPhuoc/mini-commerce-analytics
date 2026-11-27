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


class DagsterTickRetentionTest(unittest.TestCase):
    def test_config_survives_restart_and_purges_only_old_finished_ticks(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            start = Path(__file__).resolve().parents[3] / "infra/full/dagster-start.py"
            with patch.dict(os.environ, {"DAGSTER_HOME": directory}), \
                 patch.object(sys, "argv", [str(start), "code"]), \
                 patch("os.chdir"), patch("os.execvp"):
                runpy.run_path(str(start))
            config_path = home / "dagster.yaml"
            config = json.loads(config_path.read_text(encoding="utf-8"))
            # Exercise the same retention settings with isolated SQLite instead of pilot PostgreSQL.
            config["storage"] = {"sqlite": {"base_dir": directory}}
            config_path.write_text(json.dumps(config), encoding="utf-8")
            now = 1_800_000_000.0
            origin, selector = "fixture-origin", "fixture-selector"
            with DagsterInstance.from_config(directory) as instance:
                for kind in (InstigatorType.SENSOR, InstigatorType.SCHEDULE):
                    settings = instance.get_tick_retention_settings(kind)
                    self.assertEqual([settings[s] for s in (TickStatus.SKIPPED, TickStatus.SUCCESS, TickStatus.FAILURE)], [30, 30, 30])
                    self.assertEqual(settings[TickStatus.STARTED], -1)
                for name, status, age in (
                    (origin, TickStatus.SKIPPED, 31),
                    (origin, TickStatus.SUCCESS, 29),
                    (origin, TickStatus.STARTED, 31),
                    ("foreign-origin", TickStatus.SKIPPED, 31),
                ):
                    instance.create_tick(TickData(
                        instigator_origin_id=name, instigator_name="fixture",
                        instigator_type=InstigatorType.SENSOR, status=status,
                        timestamp=now - age * 86400,
                        selector_id=selector if name == origin else "foreign-selector",
                        run_ids=["synthetic-run"] if status == TickStatus.SUCCESS else [],
                    ))
            with DagsterInstance.from_config(directory) as instance:
                settings = instance.get_tick_retention_settings(InstigatorType.SENSOR)
                statuses = [status for status, days in settings.items() if days == 30]
                instance.purge_ticks(origin, selector, before=now - 30 * 86400, tick_statuses=statuses)
                self.assertEqual({t.status for t in instance.get_ticks(origin, selector)}, {TickStatus.SUCCESS, TickStatus.STARTED})
                self.assertEqual(len(instance.get_ticks("foreign-origin", "foreign-selector")), 1)


if __name__ == "__main__":
    unittest.main()
