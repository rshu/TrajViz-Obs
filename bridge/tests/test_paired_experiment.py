"""The portable study preserves exact evidence and explicit trial boundaries."""

from __future__ import annotations

import json

import pytest

from trajviz_obs.dashboard_cmd import build_preloaded_insight
from trajviz_obs.errors import BridgeError
from trajviz_obs.paired_experiment import parse_study, read_study


def _document():
    return {"schema_version": 1, "pairs": [{
        "id": "add-2",
        "task": "Restore countdown state",
        "model": "Recorded model",
        "level": "agent",
        "operation": "add",
        "repeat": 2,
        "controls": {"identical_initial_files": True, "same_settings": None},
        "baseline": {"id": "baseline-2", "prompt": "  stored text\r\n", "passed": False, "requests": 0},
        "variant": {"id": "add-variant-2", "response": "private recorded reply", "tokens": 0,
                    "checks": {"passed": 3, "total": 4},
                    "events": [{"step": 1, "agent": "Reviewer", "scope": "root/review",
                                "action": "Read", "status": "completed", "target": "model.ts",
                                "phase": "Inspect"}]},
    }]}


def _parse(document):
    return parse_study(json.dumps(document).encode())


def test_study_preserves_pair_identity_text_and_missing_values(tmp_path):
    path = tmp_path / "study.json"
    path.write_text(json.dumps(_document()))
    pair = read_study(path)["pairs"][0]
    assert pair["controls"] == {"identical_initial_files": True, "same_settings": None}
    assert pair["baseline"]["prompt"] == "  stored text\r\n"
    assert pair["baseline"]["passed"] is False
    assert pair["baseline"]["requests"] == 0
    assert pair["baseline"]["tokens"] is None
    assert pair["variant"]["tokens"] == 0
    assert pair["variant"]["passed"] is None
    assert pair["variant"]["events"][0]["scope"] == "root/review"
    assert pair["variant"]["events"][0]["phase"] == "Inspect"


@pytest.mark.parametrize(("change", "message"), [
    (lambda data: data.update(schema_version=True), "schema_version"),
    (lambda data: data["pairs"].append(data["pairs"][0]), "duplicate pair IDs"),
    (lambda data: data["pairs"][0]["variant"].update(id="baseline-2"), "distinct baseline and variant"),
    (lambda data: data["pairs"][0]["variant"].update(tokens=True), "tokens"),
    (lambda data: data["pairs"][0]["variant"].update(cost_usd=float("inf")), "cost_usd"),
    (lambda data: data["pairs"][0]["variant"].update(checks={"passed": 2, "total": 1}), "total checks"),
    (lambda data: data["pairs"][0].update(level="request"), "request-only"),
    (lambda data: data["pairs"][0]["variant"]["events"].append(
        {"step": 0, "agent": "Main", "action": "Read", "status": "completed"}), "step order"),
])
def test_invalid_study_is_rejected(change, message):
    document = _document()
    change(document)
    with pytest.raises(BridgeError, match=message):
        _parse(document)


def test_duplicate_json_object_keys_are_rejected():
    with pytest.raises(BridgeError, match="unique keys"):
        parse_study(b'{"schema_version":1,"schema_version":2,"pairs":[]}')


def test_study_only_dashboard_mounts_comparison_without_exposing_private_text():
    study = _parse(_document())
    app = build_preloaded_insight(None, ab_study=study)
    config = app.get_config_file()
    assert any(component["props"].get("selected") == "obs-paired-comparison" for component in config["components"])
    assert any(component["props"].get("elem_id") == "obs-paired-experiments" for component in config["components"])
    assert "private recorded reply" not in json.dumps(config, default=str)
    assert app._obs_display_path is None


def test_cli_launches_study_without_transcript(tmp_path, run_cli, monkeypatch):
    from trajviz_obs import dashboard_cmd

    path = tmp_path / "study.json"
    path.write_text(json.dumps(_document()))
    launched = []

    def launch(transcript, _port, **options):
        launched.append((transcript, options["ab_study"]["pairs"][0]["id"]))
        dashboard_cmd._announce("http://127.0.0.1:1234/")

    monkeypatch.setattr(dashboard_cmd, "serve_insight", launch)
    code, result = run_cli(["dashboard", "--ab-study", str(path)])
    assert code == 0 and result["url"] == "http://127.0.0.1:1234/"
    assert launched == [(None, "add-2")]
