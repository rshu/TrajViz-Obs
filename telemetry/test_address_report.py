"""The operator command lists observed addresses in private date windows."""

from __future__ import annotations

import json
import sqlite3
from datetime import date
from ipaddress import ip_address

import pytest

from . import __main__ as command
from .address_report import address_report

TODAY = date(2026, 12, 14)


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
    assert "2001:db8::10" not in text
    assert command.main([*options, "--json"]) == 0
    snapshot = json.loads(capsys.readouterr().out)
    assert snapshot == address_report(address_database, today=TODAY, days=2, as_of=date(2026, 12, 13))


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
