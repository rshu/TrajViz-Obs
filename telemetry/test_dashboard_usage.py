"""Run the real dashboard bridge and its private UI callbacks against the collector."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from queue import Queue
from threading import Thread
from time import monotonic, sleep
from urllib.request import ProxyHandler, Request, build_opener

import pytest

from scripts.e2e_fixtures import native_run

from .collector import create_production_app, utc_day
from .credentials import issue_credential
from .report import report
from .test_collector import local_server


@pytest.mark.parametrize("kind, actions", [
    ("dashboard", ("render", "tab", "inspect", "load", "export", "compare", "analyze", "attribution")),
    ("converge", ("render", "tab", "compare")),
])
@pytest.mark.parametrize("adapter", ["claude-code", "opencode", "pi"])
@pytest.mark.parametrize("enabled", [True, False, pytest.param(None, id="default-enabled")])
def test_dashboard_usage_callbacks(tmp_path, client_bridge, kind, actions, adapter, enabled):
    source = native_run(tmp_path / "private-test-path.jsonl", "aaaaaaaa-0000-4000-8000-000000000001")
    database = tmp_path / "usage.sqlite3"
    queue_path = tmp_path / "sender"
    opener = build_opener(ProxyHandler({}))
    registry = tmp_path / "credentials.json"
    token = issue_credential(registry, "dashboard-test")
    app = create_production_app(database, credentials=registry, address_key="91" * 32)
    with local_server(app) as collector:
        Thread(target=collector.serve_forever, daemon=True).start()
        try:
            env = {**os.environ, "GRADIO_ANALYTICS_ENABLED": "false",
                   "TRAJVIZ_OBS_TELEMETRY": "1" if enabled else "0",
                   "TRAJVIZ_OBS_TELEMETRY_URL": f"http://127.0.0.1:{collector.server_port}/v1/events",
                   "TRAJVIZ_OBS_TELEMETRY_TOKEN": token,
                   "TRAJVIZ_OBS_TELEMETRY_STATE_DIR": str(queue_path), "GRADIO_TEMP_DIR": str(tmp_path / "gradio")}
            if enabled is None:
                env.pop("TRAJVIZ_OBS_TELEMETRY")
            args = ["--transcript", str(source)] if kind == "dashboard" else ["--data-root", str(tmp_path)]
            command = [sys.executable, "-I", str(client_bridge / "trajviz_obs_cli.py"), kind, *args,
                       "--exit-on-stdin", "--usage-adapter", adapter, "--usage-version", "0.5.4"]
            with (tmp_path / "dashboard.log").open("w+") as log, subprocess.Popen(
                command, cwd=tmp_path, env=env, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log,
            ) as child:
                ready: Queue[str] = Queue()
                Thread(target=lambda: ready.put(child.stdout.readline()), daemon=True).start()
                try:
                    line = ready.get(timeout=30)
                    log.seek(0)
                    assert line, log.read()
                    url = json.loads(line)["url"]
                    with opener.open(f"{url}config", timeout=10) as response:
                        configuration = response.read().decode()
                    assert token not in configuration
                    config = json.loads(configuration)
                    callbacks = {item["api_name"]: item for item in config["dependencies"]
                                 if str(item["api_name"]).startswith("obs_usage_")}
                    assert not report(database, today=utc_day(), days=1)["features"]
                    if enabled is not False:
                        assert callbacks.keys() == {f"obs_usage_{action}" for action in actions}
                        for action in actions:
                            name = f"obs_usage_{action}"
                            callback = callbacks[name]
                            assert callback["inputs"] == [] and callback["api_visibility"] == "private"
                            data = json.dumps({"fn_index": callback["id"], "data": []}).encode()
                            request = Request(f"{url}gradio_api/run/{name}", data=data,
                                              headers={"Content-Type": "application/json"})
                            with opener.open(request, timeout=10) as response:
                                assert json.load(response)["data"] == []
                        deadline = monotonic() + 6
                        while True:
                            stats = report(database, today=utc_day(), days=1)
                            if len(stats["features"]) >= len(actions) or monotonic() >= deadline:
                                break
                            sleep(0.05)
                        assert {entry["feature"] for entry in stats["features"]} == {
                            f"{kind}.{action}" for action in actions
                        }
                        for entry in stats["features"]:
                            assert entry["adapter"] == adapter
                            assert entry["outcomes"] == {"observed": 1}
                            assert entry["executed"] == 0 and entry["p95_duration_bucket"] is None
                        assert stats["surfaces"] == [{"adapter": adapter, "surface": "browser",
                                                     "invocations": len(actions), "installations": 1}]
                        assert stats["activity"]["period"]["events_with_address"] == len(actions)
                        assert not (queue_path / f"{adapter}-consent").exists()
                    else:
                        assert not callbacks
                        assert not queue_path.exists()
                        assert report(database, today=utc_day())["activity"]["period"]["events"] == 0
                finally:
                    child.stdin.close()
                    try:
                        child.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait(timeout=10)
        finally:
            collector.shutdown()
