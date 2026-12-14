"""Check portable export, browser embedding, and SQLite input protection."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from http.client import HTTPConnection
from pathlib import Path
from socket import create_connection
from threading import Event
from time import monotonic, sleep
from uuid import uuid4

import pytest

from . import __main__ as command
from . import export
from .collector import create_app, database_connection, utc_day
from .credentials import REGISTRY_ENV, issue_credential
from .export import export_report, render_html

ROOT = Path(__file__).resolve().parents[1]


def embedded_text(page: str) -> str:
    block = re.search(r'<script id="embedded-report" type="application/json">(.*?)</script>', page, re.DOTALL)
    assert block is not None
    return block[1]


def test_cli_exports_the_same_snapshot_as_json_and_html(tmp_path):
    database = tmp_path / "usage.sqlite3"
    create_app(database)
    base = [sys.executable, "-m", "telemetry", "--database", str(database), "report", "--days", "2"]

    def run(*args):
        return subprocess.run([*base, *args], cwd=ROOT, capture_output=True, text=True, check=True, timeout=10)

    snapshot = json.loads(run().stdout)
    assert snapshot["format"] == "trajviz-obs-usage-report"
    assert snapshot["schema_version"] == 4
    assert snapshot["retention_days"] == 365
    assert snapshot["engagement"][0]["average_days_per_engaged_installation"] is None
    json_file = tmp_path / "exports" / "usage.json"
    html_file = tmp_path / "exports" / "usage.html"
    assert run("--json", str(json_file)).stdout.strip() == str(json_file)
    json_file.unlink()
    assert run("--html", str(html_file)).stdout.strip() == str(html_file)
    assert json.loads(json_file.read_text()) == snapshot
    assert json.loads(embedded_text(html_file.read_text(encoding="utf-8"))) == snapshot
    assert not list(html_file.parent.glob(".trajviz-obs-*.tmp"))


def test_loopback_startup_does_not_require_reverse_dns(monkeypatch):
    def unexpected_lookup(*_args):
        pytest.fail("The collector should use its bound address directly")

    monkeypatch.setattr("socket.gethostbyaddr", unexpected_lookup)
    with command._LocalServer(("127.0.0.1", 0), command._QuietHandler) as server:
        assert server.base_environ["SERVER_NAME"] == "127.0.0.1"
        assert int(server.base_environ["SERVER_PORT"]) == server.server_port > 0


def test_cli_serves_live_report_and_ingests_events_on_the_same_port(tmp_path, monkeypatch):
    monkeypatch.delenv("TRAJVIZ_OBS_INGEST_CREDENTIALS", raising=False)
    database = tmp_path / "usage.sqlite3"
    json_file = tmp_path / "usage.sqlite3.report.json"
    command = [sys.executable, "-m", "telemetry", "--database", str(database), "serve", "--port", "0"]
    log = tmp_path / "server.log"
    with log.open("wb") as stderr, subprocess.Popen(command, cwd=ROOT, stderr=stderr) as worker:
        try:
            deadline = monotonic() + 10
            while monotonic() < deadline:
                lines = log.read_text(encoding="utf-8").splitlines()
                if len(lines) >= 2 or worker.poll() is not None:
                    break
                sleep(0.03)
            assert len(lines) >= 2, lines
            address = re.fullmatch(r"http://127\.0\.0\.1:(\d+)/v1/events", lines[0])
            assert address is not None, lines
            port = int(address[1])
            assert lines[1].endswith(f"http://127.0.0.1:{port}/")
            startup = json.loads(json_file.read_text(encoding="utf-8"))
            assert startup["features"] == []
            if sys.platform != "win32":
                assert json_file.stat().st_mode & 0o777 == 0o600

            def request(method, path="/", *, body=None, headers=None):
                connection = HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    connection.request(method, path, body=body, headers=headers or {})
                    with connection.getresponse() as response:
                        return response.status, response.headers, response.read()
                finally:
                    connection.close()

            # Browsers can open a connection before sending the report request.
            with create_connection(("127.0.0.1", port), timeout=5):
                status, headers, page = request("GET")
            assert status == 200
            assert headers.get_content_type() == "text/html"
            assert headers["Cache-Control"] == "no-store"
            assert json.loads(embedded_text(page.decode("utf-8"))) == startup
            head_status, head_headers, head_body = request("HEAD")
            assert (head_status, head_body) == (200, b"")
            assert head_headers["Content-Type"] == headers["Content-Type"]
            assert int(head_headers["Content-Length"]) == len(page)
            post_status, post_headers, _ = request("POST")
            assert post_status == 405
            assert set(post_headers["Allow"].replace(" ", "").split(",")) == {"GET", "HEAD"}
            assert request("GET", headers={"Host": f"example.invalid:{port}"})[0] == 403
            assert request("GET", "/missing")[0] == 404
            assert request("GET", "/v1/events")[0] == 405

            payload = json.dumps({
                "schema_version": 1,
                "adapter": "claude-code",
                "installation_id": uuid4().hex,
                "events": [{
                    "id": uuid4().hex, "day": utc_day().isoformat(), "surface": "terminal",
                    "feature": "help", "outcome": "success", "duration_bucket": "lt_100ms", "version": "1.0.0",
                }],
            })

            def upload(_):
                status, _, body = request("POST", "/v1/events", body=payload, headers={"Content-Type": "application/json"})
                assert (status, body) == (204, b"")

            # Simultaneous retries must all be acknowledged and count once.
            with ThreadPoolExecutor(max_workers=12) as pool:
                list(pool.map(upload, range(24)))

            status, _, page = request("GET")
            assert status == 200
            snapshot = json.loads(embedded_text(page.decode("utf-8")))
            assert json.loads(json_file.read_text(encoding="utf-8")) == snapshot
            assert [(row["adapter"], row["feature"], row["invocations"]) for row in snapshot["features"]] == [
                ("claude-code", "help", 1),
            ]

            first_seen = sum(row["new_installations"] for row in snapshot["adoption"])
            assert first_seen == 1
            assert snapshot["usage"]["rolling"]["last_7_days"]["active_installations"] == 1
            assert snapshot["usage"]["rolling"]["last_30_days"]["returning_installations"] == 0
            feature, = snapshot["usage"]["features"]
            assert (feature["agent_version"], feature["category"], feature["success_rate"],
                    feature["error_rate"], feature["cancelled_rate"]) == (None, "command", 1, 0, 0)

            offline = database.with_suffix(".offline")
            database.rename(offline)
            status, headers, error = request("GET")
            assert status == 503 and headers["Cache-Control"] == "no-store"
            assert str(database).encode() not in error
            assert json.loads(json_file.read_text(encoding="utf-8")) == snapshot
            offline.rename(database)
            status, _, page = request("GET")
            assert status == 200
            assert json.loads(embedded_text(page.decode("utf-8"))) == snapshot
        finally:
            if worker.poll() is None:
                worker.terminate()
                try:
                    worker.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    worker.kill()


@pytest.mark.parametrize("from_env", [True, False])
def test_serve_refuses_to_overwrite_the_credentials_registry(tmp_path, monkeypatch, from_env):
    database = tmp_path / "usage.sqlite3"
    registry = tmp_path / "usage.sqlite3.report.json"
    issue_credential(registry, "collector-test")
    before = registry.read_bytes()
    command = [sys.executable, "-m", "telemetry", "--database", str(database), "serve", "--port", "0"]
    monkeypatch.delenv(REGISTRY_ENV, raising=False)
    if from_env:
        monkeypatch.setenv(REGISTRY_ENV, str(registry))
    else:
        command.extend(["--credentials", str(registry)])
    worker = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, timeout=10, check=False)
    assert worker.returncode == 1
    assert "credential" in worker.stderr
    assert registry.read_bytes() == before
    assert not database.exists()


def test_failed_startup_preserves_history_and_reports(tmp_path, monkeypatch):
    database = tmp_path / "usage.sqlite3"
    create_app(database)
    old_day = (utc_day() - timedelta(days=40)).isoformat()
    with database_connection(database) as connection:
        connection.execute("INSERT INTO observed_network_addresses VALUES (?, ?)", (old_day, bytes([127, 0, 0, 1])))
    args = ["--database", str(database), "--retention-days", "32", "serve", "--port"]
    with command._LocalServer(("127.0.0.1", 0), command._QuietHandler) as running:
        with pytest.raises(SystemExit) as error:
            command.main([*args, str(running.server_port)])
        assert error.value.code == 1
    for bad_path in (tmp_path / "private.json", database / "private.html"):
        with pytest.raises(SystemExit) as error:
            command.main([*args, "0", "--private-html", str(bad_path)])
        assert error.value.code == 1

    def disk_full(*_args, **_kwargs):
        raise OSError("No space left")

    monkeypatch.setattr(command, "export_report", disk_full)
    with pytest.raises(SystemExit) as error:
        command.main([*args, "0"])
    assert error.value.code == 1
    with database_connection(database, read_only=True) as connection:
        assert [row[0] for row in connection.execute("SELECT day FROM observed_network_addresses")] == [old_day]
    assert not export.live_json_path(database).exists()


def test_prune_does_not_create_a_missing_database(tmp_path):
    database = tmp_path / "missing" / "usage.sqlite3"
    with pytest.raises(SystemExit) as error:
        command.main(["--database", str(database), "prune"])
    assert error.value.code == 1
    assert not database.parent.exists()


def test_embedded_json_cannot_terminate_its_html_element():
    payload = {"probe": "</ScRiPt><img src=x onerror=alert(1)> & 😀\u2028"}
    data = embedded_text(render_html(payload))
    assert "<" not in data
    assert json.loads(data) == payload


def test_oversized_html_export_leaves_a_previous_report_intact(tmp_path, monkeypatch):
    monkeypatch.setattr(export, "_MAX_VIEWER_DATA", 16)
    database = tmp_path / "usage.sqlite3"
    destination = tmp_path / "report.html"
    destination.write_text("previous report")
    payload = {"value": "<" * 10}
    with pytest.raises(ValueError, match="Use --json"):
        export_report(payload, destination, database=database, as_html=True)
    assert destination.read_text() == "previous report"
    json_path = export_report(payload, tmp_path / "report.json", database=database, as_html=False)
    assert json.loads(json_path.read_text()) == payload


@pytest.mark.parametrize("previous_json", [True, False])
@pytest.mark.parametrize("failure", [PermissionError, KeyboardInterrupt])
def test_failed_html_replacement_rolls_back_json_copy(tmp_path, monkeypatch, previous_json, failure):
    database = tmp_path / "usage.sqlite3"
    html = tmp_path / "report.html"
    json_copy = tmp_path / "report.json"
    previous_html = render_html({"events": 1})
    previous_contents = b'{"events": 1}\n'
    html.write_text(previous_html, encoding="utf-8")
    if previous_json:
        json_copy.write_bytes(previous_contents)

    replace = os.replace

    def fail_html_replacement(source, destination):
        if destination == html:
            assert json.loads(json_copy.read_text(encoding="utf-8")) == {"events": 2}
            raise failure("HTML replacement interrupted")
        return replace(source, destination)

    monkeypatch.setattr(os, "replace", fail_html_replacement)
    with pytest.raises(failure, match="HTML replacement interrupted"):
        export_report({"events": 2}, html, database=database, as_html=True)

    assert html.read_text(encoding="utf-8") == previous_html
    if previous_json:
        assert json_copy.read_bytes() == previous_contents
    else:
        assert not json_copy.exists()
    assert not list(tmp_path.glob(".trajviz-obs-*"))


@pytest.mark.parametrize(("after", "expected"), [(".json", 1), (".html", 2)])
def test_stop_signal_after_rename_keeps_matching_pair(tmp_path, monkeypatch, after, expected):
    database, html = tmp_path / "db", tmp_path / "report.html"
    export_report({"v": 1}, html, database=database, as_html=True)
    replace = os.replace

    def stop_after_rename(source, destination):
        replace(source, destination)
        if destination.suffix == after and source.suffix == ".tmp":
            raise KeyboardInterrupt

    monkeypatch.setattr(os, "replace", stop_after_rename)
    with pytest.raises(KeyboardInterrupt):
        export_report({"v": 2}, html, database=database, as_html=True)
    assert json.loads(embedded_text(html.read_text(encoding="utf-8"))) == {"v": expected}
    assert json.loads(html.with_suffix(".json").read_bytes()) == {"v": expected}


def test_concurrent_publishers_cannot_mix_snapshots(tmp_path, monkeypatch):
    database, html = tmp_path / "db", tmp_path / "report.html"
    first_json, started, second_html = Event(), Event(), Event()
    replace = os.replace

    def pause_first_writer(source, destination):
        if destination == html and not first_json.is_set():
            first_json.set()
            assert started.wait(5)
            # Without the writer lock, the second publisher would install both files here.
            second_html.wait(0.2)
        replace(source, destination)

    def write(version):
        if version == 2:
            started.set()
        export_report({"v": version}, html, database=database, as_html=True)
        if version == 2:
            second_html.set()

    monkeypatch.setattr(os, "replace", pause_first_writer)
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(write, 1)
        assert first_json.wait(5)
        pool.submit(write, 2).result(timeout=10)
        first.result(timeout=10)
    assert json.loads(embedded_text(html.read_text(encoding="utf-8"))) == {"v": 2}
    assert json.loads(html.with_suffix(".json").read_bytes()) == {"v": 2}


@pytest.mark.parametrize("suffix", ["", "-wal", "-shm", "-journal"])
def test_export_refuses_the_database_and_sqlite_sidecars(tmp_path, suffix):
    database = tmp_path / "usage.sqlite3"
    protected = database.with_name(database.name + suffix)
    protected.write_bytes(b"existing data")
    with pytest.raises(ValueError, match="SQLite sidecar"):
        export_report({}, protected, database=database, as_html=False)
    assert protected.read_bytes() == b"existing data"


def test_export_refuses_a_database_hardlink_and_preserves_a_previous_report(tmp_path):
    database = tmp_path / "usage.sqlite3"
    create_app(database)
    alias = tmp_path / "database-alias.html"
    alias.hardlink_to(database)
    with pytest.raises(ValueError, match="source database"):
        export_report({}, alias, database=database, as_html=True)
    assert alias.samefile(database)

    destination = tmp_path / "report.json"
    destination.write_text("previous report")
    with pytest.raises(ValueError, match="JSON compliant"):
        export_report({"number": float("nan")}, destination, database=database, as_html=False)
    assert destination.read_text() == "previous report"


def test_html_json_copy_cannot_replace_the_database_or_live_copy(tmp_path):
    database = tmp_path / "usage.sqlite3"
    create_app(database)
    html = tmp_path / "usage.html"
    html.write_text("previous report")
    alias = tmp_path / "usage.json"
    alias.hardlink_to(database)
    with pytest.raises(ValueError, match="source database"):
        export_report({}, html, database=database, as_html=True)
    assert alias.samefile(database)
    assert html.read_text() == "previous report"

    html = tmp_path / "usage.sqlite3.report.html"
    with pytest.raises(ValueError, match="another report output"):
        export_report({}, html, database=database, as_html=True)
    assert not html.exists()
    assert not (tmp_path / "usage.sqlite3.report.json").exists()


def test_html_export_with_a_json_filename_still_keeps_a_distinct_copy(tmp_path):
    destination = tmp_path / "report.json"
    payload = {"events": 1}
    export_report(payload, destination, database=tmp_path / "usage.sqlite3", as_html=True)
    assert json.loads(embedded_text(destination.read_text(encoding="utf-8"))) == payload
    assert json.loads((tmp_path / "report.json.json").read_text(encoding="utf-8")) == payload
