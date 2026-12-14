"""Check the portable usage report against its published contract."""

from __future__ import annotations

import json
from copy import deepcopy
from datetime import date
from pathlib import Path
from uuid import uuid4

from jsonschema import Draft202012Validator

from bridge.telemetry_protocol import (
    _VERSION,
    ADAPTERS,
    DURATION_BUCKETS,
    FEATURES,
    OUTCOMES,
    SURFACES,
    validate_payload,
)

from .collector import DEFAULT_RETENTION_DAYS, _record, init_database
from .report import REPORT_FORMAT, REPORT_SCHEMA_VERSION, report

SCHEMA = Path(__file__).with_name("report.schema.json")


def test_report_schema_matches_format_and_ingest_allowlists():
    schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    assert schema["properties"]["format"]["const"] == REPORT_FORMAT
    assert schema["properties"]["schema_version"]["enum"] == [1, 2, 3, REPORT_SCHEMA_VERSION]
    definitions = schema["$defs"]
    assert definitions["adapter"]["enum"] == list(ADAPTERS)
    assert definitions["surface_name"]["enum"] == list(SURFACES)
    assert definitions["feature_name"]["enum"] == [feature for feature in FEATURES if feature != "activation"]
    assert definitions["outcome"]["enum"] == list(OUTCOMES)
    assert definitions["duration_bucket"]["enum"] == list(DURATION_BUCKETS)
    assert definitions["plugin_version"]["pattern"] == f"^{_VERSION.pattern}$"


def test_empty_and_populated_reports_match_schema(tmp_path):
    schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
    validator = Draft202012Validator(schema, format_checker=Draft202012Validator.FORMAT_CHECKER)
    database = tmp_path / "collector.sqlite3"
    today = date(2026, 11, 11)
    init_database(database)

    empty = report(database, today=today, days=1)
    validator.validate(empty)
    assert not empty["features"]
    assert all(row["rate"] is None for row in empty["retention"])
    # The number of rows alone cannot detect a missing adapter or offset.
    for rows in (empty["adoption"], empty["engagement"], empty["daily"], empty["retention"],
                 empty["activity"]["by_adapter"], empty["usage"]["rolling"]["by_adapter"]):
        for row in rows:
            original = row["adapter"]
            row["adapter"] = "pi" if original == "claude-code" else "claude-code"
            assert not validator.is_valid(empty)
            row["adapter"] = original
    empty["retention"][0]["days_after_first_seen"] = 30
    assert not validator.is_valid(empty)

    for adapter, surface, feature, outcome, bucket, version in (
        ("claude-code", "terminal", "overview", "success", "100ms_1s", "0.3.8"),
        ("claude-code", "browser", "dashboard.render", "observed", "lt_100ms", "0.3.8"),
        ("opencode", "desktop", "pane.tab", "cancelled", "lt_100ms", "0.5.4-rc.1"),
        ("pi", "terminal", "pane.refresh", "success", "lt_100ms", "0.1.0"),
    ):
        batch = validate_payload({
            "schema_version": 1, "adapter": adapter, "installation_id": uuid4().hex, "events": [{
                "id": uuid4().hex, "day": today.isoformat(), "surface": surface, "feature": feature,
                "outcome": outcome, "duration_bucket": bucket, "version": version,
            }],
        })
        _record(database, batch, today, DEFAULT_RETENTION_DAYS)

    populated = report(database, today=today, days=14)
    validator.validate(populated)
    previous = deepcopy(populated)
    previous["schema_version"] = 3
    for key in ("adoption", "daily", "engagement", "features", "surfaces", "versions", "retention"):
        previous[key] = [row for row in previous[key] if row["adapter"] != "pi"]
    for key in ("by_adapter", "by_agent_version"):
        previous["activity"][key] = [row for row in previous["activity"][key] if row["adapter"] != "pi"]
    previous["usage"]["rolling"]["by_adapter"] = previous["usage"]["rolling"]["by_adapter"][:2]
    previous["usage"]["features"] = [row for row in previous["usage"]["features"] if row["adapter"] != "pi"]
    validator.validate(previous)
    assert not validator.is_valid({**populated, "schema_version": 3})
    missing_pi = deepcopy(populated)
    missing_pi["adoption"] = missing_pi["adoption"][:2]
    assert not validator.is_valid(missing_pi)
    mislabeled_legacy = deepcopy(previous)
    mislabeled_legacy["features"][0]["adapter"] = "pi"
    assert not validator.is_valid(mislabeled_legacy)
    legacy = {key: value for key, value in previous.items() if key not in {"activity", "usage"}}
    validator.validate({**legacy, "schema_version": 1})
    validator.validate({**legacy, "schema_version": 2, "activity": previous["activity"]})
    assert not validator.is_valid({**legacy, "schema_version": 2})
    assert not validator.is_valid({**legacy, "activity": populated["activity"]})
    assert not validator.is_valid({**populated, "schema_version": 2})
    assert not validator.is_valid({**populated, "schema_version": 1})
    activity = populated["activity"]
    assert activity["period"]["distinct_installations"] == 4
    assert activity["period"]["distinct_addresses"] is None
    for row in (activity["today"], activity["daily"][0], activity["by_adapter"][0],
                activity["by_agent_version"][0]):
        row["address_digest"] = "private"
        assert not validator.is_valid(populated)
        del row["address_digest"]
    assert len(populated["features"]) == 4
    assert populated["features"][0]["p95_duration_bucket"] is None

    for key, invalid in (("as_of", "2026-02-30"), ("schema_version", 5), ("retention_days", 31)):
        assert not validator.is_valid({**populated, key: invalid})

    with_identifier = deepcopy(populated)
    with_identifier["features"][0]["installation_id"] = uuid4().hex
    assert not validator.is_valid(with_identifier)

    malformed = deepcopy(populated)
    malformed["usage"]["features"][0]["agent_version"] = "2.1.311\n"
    assert not validator.is_valid(malformed)
