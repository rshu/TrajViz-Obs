"""The operator command lists observed addresses in private date windows."""

from __future__ import annotations

import json
import os
import re
import sqlite3
from datetime import date
from ipaddress import ip_address
from pathlib import Path
from uuid import uuid4

import pytest

from . import __main__ as command
from . import address_report as addresses
from . import collector, export
from .address_report import address_report, local_display_row, private_snapshot
from .collector import create_app
from .export import live_json_path, write_private_html
from .test_collector import batch, event
from .test_ingestion_controls import submit

TODAY = date(2026, 12, 14)


@pytest.fixture(autouse=True)
def example_lan(monkeypatch):
    monkeypatch.setattr(addresses, "collector_lan", lambda: {
        "ip_address": "100.85.1.2", "interface": "Ethernet </script> 2", "type": "shared",
    })
    monkeypatch.setattr(command, "utc_day", lambda: TODAY)


@pytest.fixture
def address_database(tmp_path):
    database = tmp_path / "usage.sqlite3"
    observations = [
        ("2026-12-14", "2001:db8::10"),
        ("2026-12-12", "2001:db8::2"),
        ("2026-12-11", "192.0.2.10"),
        ("2026-12-12", "192.0.2.2"),
        ("2026-12-14", "192.0.2.2"),
        ("2026-12-12", "192.0.2.10"),
        ("2026-12-13", "192.0.2.10"),
        ("2026-12-11", "192.0.2.1"),
    ]
    connection = sqlite3.connect(database)
    try:
        with connection:
            connection.execute(
                """CREATE TABLE observed_network_addresses(
                    day TEXT NOT NULL, address BLOB NOT NULL, PRIMARY KEY(day, address)
                ) WITHOUT ROWID""",
            )
            connection.executemany(
                "INSERT INTO observed_network_addresses VALUES (?, ?)",
                [(day, ip_address(address).packed) for day, address in observations],
            )
    finally:
        connection.close()
    return database


def test_address_report_sorts_numerically_and_summarizes_the_selected_days(address_database):
    snapshot = address_report(address_database, today=TODAY, days=3)
    assert snapshot["period_start"] == "2026-12-12"
    assert snapshot["as_of"] == "2026-12-14"
    assert snapshot["total_addresses"] == 4
    rows = snapshot["addresses"]
    assert [(row["ip_address"], row["first_seen"], row["last_seen"], row["observed_days"]) for row in rows] == [
        ("192.0.2.2", "2026-12-12", "2026-12-14", 2),
        ("192.0.2.10", "2026-12-12", "2026-12-13", 2),
        ("2001:db8::2", "2026-12-12", "2026-12-12", 1),
        ("2001:db8::10", "2026-12-14", "2026-12-14", 1),
    ]


def test_private_join_dates_respect_retention_and_historical_report_end(address_database):
    collector.init_database(address_database)
    with sqlite3.connect(address_database) as connection:
        connection.executemany(
            "INSERT INTO observed_network_addresses VALUES (?, ?)",
            [(day, ip_address(ip).packed) for day, ip in [
                ("2026-11-12", "192.0.2.10"),  # Outside the 32 retained days.
                ("2026-11-13", "::1"), ("2026-12-12", "127.0.0.1"),
                ("2026-12-12", "100.85.1.2"), ("2026-12-13", "10.0.0.2"),
            ]],
        )
    options = dict(today=TODAY, retention_days=32, as_of=date(2026, 12, 13), days=2)
    aggregate, network = private_snapshot(address_database, **options)
    rows = {row["ip_address"]: row for row in network["addresses"]}
    assert list(rows) == ["10.0.0.2", "100.85.1.2", "127.0.0.1", "192.0.2.2", "192.0.2.10", "2001:db8::2"]
    assert network["local_index"] == 1
    assert network["local_row"]["joined"] == "2026-11-13"
    assert network["local_row"]["observed_days"] == 1
    assert rows["127.0.0.1"]["joined"] == "2026-12-12"
    assert rows["192.0.2.10"]["joined"] == "2026-12-11"
    assert rows["192.0.2.10"]["first_seen"] == "2026-12-12"
    assert rows["192.0.2.2"]["last_seen"] == "2026-12-12"
    assert "joined" not in address_report(address_database, **options)["addresses"][0]
    assert "192.0.2.10" not in json.dumps(aggregate)


def test_private_table_sorts_all_pages_in_browser(address_database, tmp_path):
    playwright = pytest.importorskip("playwright.sync_api")
    collector.init_database(address_database)
    with sqlite3.connect(address_database) as connection:
        connection.executemany("INSERT INTO observed_network_addresses VALUES (?, ?)", [
            (TODAY.isoformat(), ip_address(f"10.0.0.{n}").packed) for n in range(1, 51)
        ])
    snapshot, network = private_snapshot(address_database, today=TODAY, days=3, retention_days=365)
    path = tmp_path / "addresses.html"
    path.write_text(export.render_private_html(snapshot, network), encoding="utf-8")
    with playwright.sync_playwright() as pw:
        channel = None if Path(pw.chromium.executable_path).is_file() else "chrome"
        try:
            browser = pw.chromium.launch(channel=channel)
        except playwright.Error as exc:
            if "not found" in str(exc):
                pytest.skip("Install Playwright Chromium or Chrome to test private report controls.")
            raise
        page = browser.new_page()
        page.goto(path.as_uri())
        ips = page.locator("#peers tbody code")
        assert ips.all_text_contents()[:2] == ["10.0.0.1", "10.0.0.2"]
        page.get_by_role("button", name="IP address", exact=True).click()
        assert ips.all_text_contents()[:2] == ["2001:db8::10", "2001:db8::2"]
        page.locator("#peers-next").click()
        assert ips.count() == 4
        joined = page.get_by_role("button", name="Join date (UTC)")
        joined.press("Enter")
        assert ips.count() == 50 and page.locator("#peers-prev").is_disabled()
        assert page.locator("#peers th[aria-sort]").get_attribute("aria-sort") == "descending"
        joined.press("Space")
        assert ips.first.text_content() == "192.0.2.10"
        page.locator('[data-language="zh-CN"]').click()
        assert page.locator("#peers th[aria-sort]").get_attribute("aria-sort") == "ascending"
        assert ips.first.text_content() == "192.0.2.10"
        browser.close()


def test_private_address_command_renders_table_or_explicit_json(address_database, monkeypatch, capsys):
    monkeypatch.setattr(command, "utc_day", lambda: TODAY)
    options = ["--database", str(address_database), "addresses", "--days", "2", "--as-of", "2026-12-13"]
    assert command.main(options) == 0
    text = capsys.readouterr().out
    assert "3 unique IP addresses observed (2026-12-12 through 2026-12-13 UTC)" in text
    assert "First seen" in text and "Last seen" in text and "Days observed" in text
    assert "Current collector LAN IP: 100.85.1.2" in text
    assert "2001:db8::10" not in text
    assert command.main([*options, "--json"]) == 0
    snapshot = json.loads(capsys.readouterr().out)
    assert snapshot == address_report(address_database, today=TODAY, days=2, as_of=date(2026, 12, 13))


def test_private_file_stays_out_of_live_report_and_exports(tmp_path, monkeypatch):
    database = tmp_path / "usage.sqlite3"
    private = tmp_path / "private.html"
    app = create_app(database, address_key="12" * 32, store_addresses=True)
    view = command._with_local_report(app, database, 365, None, private_html=private)
    assert private.is_file() and not private.with_suffix(".json").exists()
    with sqlite3.connect(database) as connection:
        connection.execute("INSERT INTO observed_network_addresses VALUES (?, ?)",
                           (TODAY.isoformat(), ip_address("127.0.0.1").packed))
    response = []
    body = b"".join(view({"PATH_INFO": "/", "HTTP_HOST": "127.0.0.1", "REQUEST_METHOD": "GET"},
                         lambda status, headers: response.append(status)))
    assert response == ["200 OK"]
    html = private.read_text(encoding="utf-8")
    assert "Ethernet </script>" not in html
    private_block = re.search(r'<script id="private-network" type="application/json">(.*?)</script>', html)
    network = json.loads(private_block[1])
    assert network["collector_lan"]["ip_address"] == "100.85.1.2"
    assert network["total_addresses"] == 1
    assert network["addresses"][0]["ip_address"] == "127.0.0.1"
    assert network["addresses"][0]["type"] == "loopback"
    assert network["local_row"] == {"ip_address": "100.85.1.2", "type": "local", "joined": TODAY.isoformat(),
                                    "first_seen": TODAY.isoformat(), "last_seen": TODAY.isoformat(), "observed_days": 1}
    if os.name != "nt":
        assert private.stat().st_mode & 0o777 == 0o600
    for raw in (b"100.85.1.2", b"127.0.0.1", b'Ethernet', b'id="private-network"'):
        assert raw not in body and raw not in live_json_path(database).read_bytes()
    monkeypatch.setattr(addresses, "collector_lan", lambda: None)
    assert command.main(["--database", str(database), "addresses", "--html", str(private)]) == 0
    offline = private.read_text(encoding="utf-8")
    assert '"collector_lan":null' in offline and '"local_row":null' in offline


def test_display_groups_local_addresses_by_distinct_utc_day_only(address_database):
    events = [
        ("2026-12-11", "127.0.0.1"), ("2026-12-12", "127.0.0.1"), ("2026-12-12", "::1"),
        ("2026-12-12", "100.85.1.2"), ("2026-12-13", "127.0.0.7"), ("2026-12-14", "100.85.1.2"),
    ]
    with sqlite3.connect(address_database) as connection:
        connection.row_factory = sqlite3.Row
        assert local_display_row(connection, address_report(connection, today=TODAY, days=3)) is None
        connection.executemany("INSERT INTO observed_network_addresses VALUES (?, ?)",
                               [(day, ip_address(ip).packed) for day, ip in events])
        raw = address_report(connection, today=TODAY, days=3)
        assert local_display_row(connection, raw, retained_from="2026-12-01") == {
            "ip_address": "100.85.1.2", "type": "local", "joined": "2026-12-11", "first_seen": "2026-12-12",
            "last_seen": "2026-12-14", "observed_days": 3,
        }
        assert raw["total_addresses"] == 8
        assert raw == address_report(connection, today=TODAY, days=3)


def test_live_addresses_require_opt_in_and_a_direct_loopback_request(tmp_path):
    database = tmp_path / "usage.sqlite3"
    app = create_app(database, address_key="12" * 32, store_addresses=True)
    default = command._with_local_report(app, database, 365, None)
    live = command._with_local_report(app, database, 365, None, show_addresses=True)

    def get(view, **overrides):
        environ = {"PATH_INFO": "/", "HTTP_HOST": "127.0.0.1:8765", "REQUEST_METHOD": "GET",
                   "REMOTE_ADDR": "127.0.0.1", **overrides}
        response = []
        body = b"".join(view(environ, lambda status, headers: response.append((status, dict(headers)))))
        (status, headers), = response
        assert headers["Cache-Control"] == "no-store"
        return status, body

    status, initial = get(live)
    assert status == "200 OK" and b'id="private-network"' in initial
    assert b"100.85.1.2" in initial and b"192.0.2.10" not in initial
    with sqlite3.connect(database) as connection:
        connection.execute("INSERT INTO observed_network_addresses VALUES (?, ?)",
                           (TODAY.isoformat(), ip_address("192.0.2.10").packed))
    status, refreshed = get(live)
    assert status == "200 OK" and b"192.0.2.10" in refreshed
    assert b"Ethernet </script>" not in refreshed
    assert json.loads(live_json_path(database).read_bytes()) == command.report(database, today=TODAY)

    status, shared = get(default)
    assert status == "200 OK"
    for overrides in ({"REMOTE_ADDR": "192.0.2.8"}, {"HTTP_HOST": "example.invalid"}, {"REMOTE_ADDR": ""},
                      {"HTTP_X_FORWARDED_HOST": "example.invalid"}, {"HTTP_X_REAL_IP": "192.0.2.8"},
                      {"HTTP_FORWARDED": "for=192.0.2.8"}, {"HTTP_X_FORWARDED_FOR": "192.0.2.8"}):
        status, body = get(live, **overrides)
        assert status == "403 Forbidden"
        assert b'id="private-network"' not in body
    for raw in (b"100.85.1.2", b"192.0.2.10", b'id="private-network"'):
        assert raw not in shared and raw not in live_json_path(database).read_bytes()


def test_private_export_protects_collector_and_existing_json(tmp_path):
    database = tmp_path / "database.html"
    database.write_bytes(b"untouched")
    with pytest.raises(ValueError, match="replace"):
        write_private_html("", database, database=database)
    assert database.read_bytes() == b"untouched"
    with pytest.raises(ValueError, match="dedicated"):
        write_private_html("", live_json_path(database), database=database)


def test_private_report_cannot_replace_public_output(tmp_path, capsys):
    database = tmp_path / "usage.sqlite3"
    create_app(database)
    destination = tmp_path / "shared.html"
    export.export_report({"events": 1}, destination, database=database, as_html=True)
    before = destination.read_bytes()
    with pytest.raises(SystemExit):
        command.main(["--database", str(database), "addresses", "--html", str(destination)])
    assert "dedicated" in capsys.readouterr().err
    assert destination.read_bytes() == before
    assert json.loads(destination.with_suffix(".json").read_bytes()) == {"events": 1}


@pytest.mark.parametrize("show_addresses", [True, False])
def test_private_file_failure_does_not_block_live_report_or_json(tmp_path, capsys, show_addresses):
    database = tmp_path / "usage.sqlite3"
    private = tmp_path / "private.html"
    view = command._with_local_report(create_app(database), database, 365, None, private, show_addresses=show_addresses)
    private.write_bytes(b"now shared")
    live_json_path(database).unlink()
    response = []
    body = b"".join(view({"PATH_INFO": "/", "HTTP_HOST": "127.0.0.1", "REMOTE_ADDR": "127.0.0.1",
                          "REQUEST_METHOD": "GET"}, lambda status, headers: response.append(status)))
    assert response == ["200 OK"]
    assert (b'id="private-network"' in body) == show_addresses
    assert "could not refresh" in capsys.readouterr().err
    assert b"100.85.1.2" not in live_json_path(database).read_bytes()
    assert private.read_bytes() == b"now shared"


def test_oversized_private_report_keeps_json_and_ingest_available(tmp_path, monkeypatch, capsys):
    database = tmp_path / "usage.sqlite3"
    private = tmp_path / "private.html"
    monkeypatch.setattr(collector, "utc_day", lambda: TODAY)
    monkeypatch.setattr(export, "_MAX_VIEWER_DATA", 10)
    view = command._with_local_report(create_app(database), database, 365, None, private, show_addresses=True)
    assert "viewer limit" in capsys.readouterr().err
    assert not private.exists()
    assert json.loads(live_json_path(database).read_bytes())["engagement"]
    response = []
    environ = {"PATH_INFO": "/", "HTTP_HOST": "127.0.0.1", "REMOTE_ADDR": "127.0.0.1", "REQUEST_METHOD": "GET"}
    body = b"".join(view(environ, lambda status, headers: response.append(status)))
    assert response == ["503 Service Unavailable"] and b"--json" in body
    assert submit(view, batch(uuid4().hex, event(TODAY)))[0] == 204
    monkeypatch.setattr(export, "_MAX_VIEWER_DATA", 5 * 1024 * 1024)
    body = b"".join(view(environ, lambda status, headers: response.append(status)))
    assert response[-1] == "200 OK" and body.decode() == private.read_text(encoding="utf-8")
    assert json.loads(live_json_path(database).read_bytes())["features"][0]["invocations"] == 1


def test_oversized_ip_table_does_not_block_aggregate_dashboard(tmp_path, monkeypatch, capsys):
    database = tmp_path / "usage.sqlite3"
    private = tmp_path / "private.html"
    monkeypatch.setattr(addresses, "collector_lan", lambda: {"interface": "a" * 100000})
    monkeypatch.setattr(export, "_MAX_VIEWER_DATA", 90000)
    view = command._with_local_report(create_app(database), database, 365, None, private)
    response = []
    body = b"".join(view({"PATH_INFO": "/", "HTTP_HOST": "127.0.0.1", "REQUEST_METHOD": "GET"},
                         lambda status, headers: response.append(status)))
    assert "IP list exceeds" in capsys.readouterr().err
    assert response == ["200 OK"] and b'id="private-network"' not in body
    assert live_json_path(database).exists() and not private.exists()


def test_address_report_does_not_create_or_backfill_missing_table(tmp_path):
    database = tmp_path / "legacy.sqlite3"
    connection = sqlite3.connect(database)
    try:
        with connection:
            connection.execute("CREATE TABLE events(address_digest BLOB)")
            connection.execute("INSERT INTO events VALUES (?)", (bytes(range(32)),))
        snapshot = address_report(database, today=TODAY)
        assert snapshot["total_addresses"] == 0 and not snapshot["addresses"]
        assert connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall() == [("events",)]
    finally:
        connection.close()


@pytest.mark.parametrize(("days", "as_of", "message"), [
    (0, TODAY, "days must be between"),
    (33, TODAY, "days must be between"),
    (3, date(2026, 12, 15), "must fit within retention"),
    (3, date(2026, 11, 14), "must fit within retention"),
])
def test_address_report_rejects_invalid_or_unretained_windows(address_database, days, as_of, message):
    with pytest.raises(ValueError, match=message):
        address_report(address_database, today=TODAY, days=days, retention_days=32, as_of=as_of)
