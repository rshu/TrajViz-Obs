"""Structural limits precede derived projection without discarding raw evidence."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import agent_trajviz
import jsonschema
import pytest
from agent_trajviz.insight import prompt_construction as core
from agent_trajviz.insight.ui import prompt_tab
from test_deveco import message, native, write
from test_deveco_requests import captured

from trajviz_obs.compat import load_run
from trajviz_obs.deveco_prompt_components import (
    MAX_INVENTORY_COMPONENTS,
    MAX_PROJECTION_DEPTH,
    MAX_PROJECTION_NODES,
    request_projection_coverage,
)
from trajviz_obs.deveco_request_ui import _render_binding
from trajviz_obs.deveco_requests import inspect_prompt_construction, load_request_evidence


def _run(tmp_path):
    return load_run(str(write(tmp_path, native(messages=[message(mid="u", role="user"),
        message(mid="a"), message(mid="b"), message(mid="c")]))))


def _body():
    return {"messages": [{"role": "user", "content": "large prompt"} for _ in range(MAX_INVENTORY_COMPONENTS + 1)]}


@pytest.mark.parametrize("oversized", ["selected", "previous", "unselected_history"])
def test_overbudget_requests_never_reach_projection_or_history_components(tmp_path, monkeypatch, oversized):
    import trajviz_obs.deveco_requests as requests

    run = _run(tmp_path)
    oversized_aid = {"selected": "c", "previous": "b", "unselected_history": "a"}[oversized]
    records = {}
    for order, aid in enumerate(("a", "b", "c"), 1):
        root, meta, _, _, raw = captured(tmp_path, aid=aid, body=_body() if aid == oversized_aid else None,
            observed_at=f"2026-11-26T10:00:0{order}Z")
        records[aid] = meta, raw
    evidence = load_request_evidence(root, native_raw=run.raw, steps=run.steps)
    projected = []
    original_detail, original_components = requests._record_detail, core._components

    def detail(entry, *args, **kwargs):
        if kwargs.get("project", True):
            projected.append(entry["metadata"]["assistant_message_id"])
        return original_detail(entry, *args, **kwargs)

    def components(detail):
        # A failing sentinel catches selected, previous and history paths. It
        # also verifies the gate is applied before the engine sees the body.
        if "derived_analysis_coverage" in detail:
            assert detail["derived_analysis_coverage"]["complete"] is True
            assert len(detail["request_body"].get("messages", [])) <= MAX_INVENTORY_COMPONENTS
        return original_components(detail)

    monkeypatch.setattr(requests, "_record_detail", detail)
    monkeypatch.setattr(core, "_components", components)
    data = inspect_prompt_construction(run.raw, run.steps, records["c"][0]["request_id"], evidence=evidence)
    points = {row["id"]: row for row in data["evolution"]}
    assert points[records[oversized_aid][0]["request_id"]]["composition"] is None
    assert data["composition_history"]["complete"] is False
    assert data["composition_history"]["computed_requests"] == 2
    assert data["composition_history"]["total_requests"] == 3
    assert "not an empty prompt" in " ".join(data["composition_history"]["limitations"])
    assert all("serialized_body" not in row and "request_body" not in row for row in data["requests"])
    assert "large prompt" not in json.dumps(data["evolution"])
    if oversized == "unselected_history":
        assert oversized_aid not in projected
        assert data["selected_request"]["changes"]["available"] is True
    else:
        assert data["selected_request"]["changes"]["available"] is False
        assert data["selected_request"]["component_delta"]["available"] is False
    if oversized == "selected":
        selected = data["selected_request"]
        meta, raw = records["c"]
        assert selected["request_body"] == json.loads(raw)
        assert selected["serialized_body"].encode() == raw
        assert selected["body_sha256"] == hashlib.sha256(raw).hexdigest()
        assert selected["coverage"]["complete"] is True
        assert selected["component_inventory"] == selected["components"] == []
        assert selected["component_inventory_coverage"]["loaded_components"] == 0
        assert selected["token_estimate"]["available"] is selected["composition"]["available"] is False
        assert selected["token_estimate"]["partial"] is selected["composition"]["partial"] is True
        assert selected["prompt_event_coverage"]["instructions"] == "unavailable"
        selected["request_body"]["messages"][0]["content"] = "mutated view"
        # The raw JSON remains detached from the reader's reusable evidence.
        assert all(entry["json"].get("messages", [{}])[0].get("content") != "mutated view"
                   for entry in evidence._records)
    payload = run.view("prompt_construction").to_dict()
    payload["data"] = data
    schema = Path(agent_trajviz.__file__).parent / "schemas/prompt_construction.schema.json"
    jsonschema.validate(payload, json.loads(schema.read_text()))


@pytest.mark.parametrize("kind", ["nested_nodes", "nested_depth"])
def test_nested_json_is_bounded_even_with_one_inventory_component(tmp_path, monkeypatch, kind):
    if kind == "nested_nodes":
        body = {"provider_setting": [0] * MAX_PROJECTION_NODES}
        expected = "node_limit"
    else:
        # Construct the wire JSON without Python's recursive encoder; this
        # depth is valid for the reader but exceeds deepcopy's call budget.
        body = ('{"provider_setting":' + '[' * (MAX_PROJECTION_DEPTH * 4)
                + '"exact nested value"' + ']' * (MAX_PROJECTION_DEPTH * 4) + '}').encode()
        expected = "depth_limit"
    run = _run(tmp_path)
    root, _, _, _, raw = captured(tmp_path, body=body)
    evidence = load_request_evidence(root, native_raw=run.raw, steps=run.steps)
    def fail(detail):
        pytest.fail("overbudget JSON reached derived projection")
    monkeypatch.setattr(core, "_components", fail)
    data = inspect_prompt_construction(run.raw, run.steps, evidence=evidence)
    selected = data["selected_request"]
    assert selected["derived_analysis_coverage"]["reason"] == expected
    assert selected["request_body"] == json.loads(raw)
    assert selected["serialized_body"].encode() == raw
    assert data["composition_history"]["computed_requests"] == 0
    assert data["evolution"][0]["composition"] is None


def test_projection_budget_keeps_normal_and_empty_bodies_analyzable():
    for body in ({}, {"messages": [], "tools": [], "instructions": ""},
                 {"messages": [{"role": "user", "content": "正常内容"}]}):
        assert request_projection_coverage(body)["complete"] is True


def test_native_step_binding_scales_linearly_and_rejects_duplicate_owners(tmp_path):
    from trajviz_obs.deveco_requests import _native

    run = _run(tmp_path)
    count, calls = 256, 0

    class Step(dict):
        def get(self, *args):
            nonlocal calls
            calls += 1
            return super().get(*args)

    run.raw["messages"] = [{"info": {"id": str(index), "sessionID": "root", "role": "assistant"}}
                           for index in range(count)]
    steps = [Step(id=str(index), session_id="root", role="assistant", index=index, raw_index=index)
             for index in range(count)]
    _, _, indexed, _ = _native(run.raw, steps)
    assert len(indexed) == count
    # Count lookups instead of asserting a machine-specific wall-clock time.
    # A scan of previous owners per step would exceed this linear bound.
    assert calls <= 12 * count
    # An index shared by three owners cannot pick a winner. A repeated native
    # identity is ambiguous even when its duplicate claims a different index.
    conflicting = [*steps, {**steps[1], "index": 0}, {**steps[2], "index": 0}]
    _, _, indexed, _ = _native(run.raw, conflicting)
    assert all(("root", str(index)) not in indexed for index in (0, 1, 2))
    assert len(indexed) == count - 3


def test_ui_shows_unavailable_instead_of_an_empty_prompt_for_overbudget_capture(tmp_path):
    run = _run(tmp_path)
    root, *_ = captured(tmp_path, body=_body())
    evidence = load_request_evidence(root, native_raw=run.raw, steps=run.steps)
    data = inspect_prompt_construction(run.raw, run.steps, evidence=evidence)
    scoped_run = SimpleNamespace(format="deveco", steps=run.steps,
        view=lambda *args, **kwargs: SimpleNamespace(data=data))
    rendered = _render_binding(prompt_tab)(scoped_run)
    assert rendered[5] is data["selected_request"]
    summary, inventory, changes = rendered[2:5]
    for html in (summary, inventory, changes):
        assert "not an empty prompt" in html
        assert "Evidence JSON" in html
    assert "Estimated visible tokens" not in summary
    assert "pc-stats" not in summary
    assert "No components in this group" not in inventory
    assert "超出分析预算" in summary and "JSON Pointer" in inventory
    figure = rendered[1].get("value")
    if figure is not None:
        for trace in figure.data:
            if trace.type == "bar":
                assert all(value is None for value in trace.y)
