"""The operator command lists observed addresses in private date windows."""

from __future__ import annotations

import json
import os
import re
import sqlite3
from datetime import date
from ipaddress import ip_address

import pytest

from . import __main__ as command
from . import address_report as addresses
from .address_report import address_report
from .collector import create_app
from .export import export_private_html, live_json_path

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
    if os.name != "nt":
        assert private.stat().st_mode & 0o777 == 0o600
    for raw in (b"100.85.1.2", b"127.0.0.1", b'Ethernet', b'id="private-network"'):
        assert raw not in body and raw not in live_json_path(database).read_bytes()
    monkeypatch.setattr(addresses, "collector_lan", lambda: None)
    assert command.main(["--database", str(database), "addresses", "--html", str(private)]) == 0
    assert '"collector_lan":null' in private.read_text(encoding="utf-8")


def test_private_export_protects_collector_and_existing_json(tmp_path):
    database = tmp_path / "database.html"
    database.write_bytes(b"untouched")
    with pytest.raises(ValueError, match="replace"):
        export_private_html({}, {}, database, database=database)
    assert database.read_bytes() == b"untouched"
    with pytest.raises(ValueError, match="dedicated"):
        export_private_html({}, {}, live_json_path(database), database=database)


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
