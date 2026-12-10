from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from trajviz_obs import workflow_navigation_model
from trajviz_obs.compat import load_run
from trajviz_obs.workflow_navigation_model import workflow_navigation_data

START = 1_790_000_000_000


def _session(session, messages, *, parent=None, title=None, children=()):
    info = {"id": session, "title": title or session, "time": {"created": START, "updated": START + 90}}
    if parent:
        info["parentID"] = parent
    return {"source_format": "deveco_v1", "schema_version": 1, "directory": "/test/project",
            "session": info, "messages": messages, "children": list(children)}


def _message(session, message, time, *parts, role="assistant"):
    info = {"id": message, "sessionID": session, "role": role, "agent": "build",
            "time": {"created": START + time, "completed": START + time + 1}}
    return {"info": info, "parts": list(parts) or [{"type": "text", "text": message}]}


def _call(call, session, *, tool="task", **metadata):
    return {"type": "tool", "id": f"part-{call}", "callID": call, "tool": tool,
            "state": {"status": "completed", "input": {"description": f"Delegate {call}"},
                      "metadata": {"sessionId": session, **metadata}}}


def _load(tmp_path, native):
    path = tmp_path / "native.json"
    path.write_text(json.dumps(native))
    return load_run(str(path))


def _positions(data):
    return {tuple(json.loads(step["id"])): index for index, step in data["steps"].items()}


def test_nested_parallel_and_repeated_calls_keep_exact_caller_steps(tmp_path):
    grandchild = _session("grand", [_message("grand", "work", 24)], parent="a")
    child_a = _session(
        "a", [_message("a", "nested", 20, _call("launch-grand", "grand")), _message("a", "done", 40)],
        parent="root", title="Reviewer", children=[grandchild],
    )
    child_b = _session("b", [_message("b", "work", 18)], parent="root", title="Reviewer")
    native = _session("root", [
        _message("root", "user", 1, role="user"),
        _message("root", "launch", 10, _call("launch-a", "a"), _call("launch-b", "b")),
        _message("root", "launch-again", 30, _call("launch-again", "a"), _call("ordinary", "a", tool="bash")),
        _message("root", "final", 35),
    ], children=[child_a, child_b])
    data = workflow_navigation_data(_load(tmp_path, native))
    positions = _positions(data)
    launch, relaunch = positions["root", "launch"], positions["root", "launch-again"]
    assert data["root"] == "root"
    assert ("root", "user") not in positions
    assert data["sessions"]["root"]["steps"] == [launch, relaunch, positions["root", "final"]]
    assert [(row["session"], row["call"]) for row in data["steps"][launch]["children"]] == [
        ("a", "launch-a"), ("b", "launch-b"),
    ]
    assert [row["call"] for row in data["steps"][relaunch]["children"]] == ["launch-again"]
    assert data["sessions"]["a"]["steps"] == [positions["a", "nested"], positions["a", "done"]]
    assert data["sessions"]["a"]["callers"] == [
        {"step": launch, "call": "launch-a"}, {"step": relaunch, "call": "launch-again"},
    ]
    assert data["sessions"]["a"]["shared"] and not data["sessions"]["b"]["shared"]
    assert data["sessions"]["grand"]["callers"] == [{"step": positions["a", "nested"], "call": "launch-grand"}]


def test_verified_empty_session_keeps_its_caller_and_unverified_edges_do_not_link(tmp_path):
    wrong_parent = _session("wrong", [_message("wrong", "work", 20)], parent="other")
    recorded = _session("recorded", [_message("recorded", "work", 21)], parent="root")
    empty = _session("empty", [], parent="root")
    native = _session("root", [_message(
        "root", "launch", 10,
        _call("missing", "missing"), _call("wrong", "wrong"), _call("empty", "empty"),
        _call("conflict", "recorded", sessionID="different"),
        _call("same-id", "recorded"), _call("same-id", "ignored", tool="bash"),
    )], children=[wrong_parent, empty, recorded])
    data = workflow_navigation_data(_load(tmp_path, native))
    children = data["steps"][_positions(data)["root", "launch"]]["children"]
    assert [(row["call"], row["status"], row["session"]) for row in children] == [
        ("missing", "unavailable", None), ("wrong", "unconfirmed", None),
        ("empty", "linked", "empty"), ("conflict", "ambiguous", None), ("same-id", "ambiguous", None),
    ]
    assert data["sessions"]["recorded"]["callers"] == []
    empty_frame = data["sessions"]["empty"]
    assert empty_frame["callers"] == [{"step": 0, "call": "empty"}]
    assert empty_frame["steps"] == empty_frame["users"] == []
    assert empty_frame["steps_beyond_limit"] == 0
    assert "wrong" not in data["sessions"]


def test_native_step_identity_survives_inserted_records(tmp_path):
    response = _message("root", "answer", 30)
    native = _session("root", [response])
    initial = workflow_navigation_data(_load(tmp_path, native))
    native["messages"].insert(0, _message("root", "earlier", 10))
    updated = workflow_navigation_data(_load(tmp_path, native))
    assert initial["steps"][0]["id"] == updated["steps"][1]["id"]


def test_native_user_cards_retain_their_agent_context(tmp_path):
    child = _session("child", [
        _message("child", "child-user", 20, role="user"),
        _message("child", "child-answer", 30),
    ], parent="root")
    source = _session("root", [
        _message("root", "root-user", 1, role="user"),
        _message("root", "launch", 10, _call("spawn", "child")),
    ], children=[child])
    run = _load(tmp_path, source)
    data = workflow_navigation_data(run)
    owners = {step["index"]: step["session_id"] for step in run.steps if step["role"] == "user"}
    assert {index: record["session"] for index, record in data["user_steps"].items()} == owners
    for index, session in owners.items():
        assert data["sessions"][session]["users"] == [index]
        assert json.loads(data["user_steps"][index]["id"])[0] == session
    assert set(owners.values()) == {"root", "child"}
    assert not data["steps"].keys() & data["user_steps"].keys()


def test_verified_user_only_session_has_a_card_and_exact_caller(tmp_path):
    child = _session("child", [_message("child", "work requested", 20, role="user")], parent="root")
    native = _session("root", [_message("root", "launch", 10, _call("spawn", "child"))], children=[child])
    data = workflow_navigation_data(_load(tmp_path, native))
    frame = data["sessions"]["child"]
    assert frame["users"] == [1]
    assert frame["steps"] == []
    assert frame["callers"] == [{"step": 0, "call": "spawn"}]
    assert data["steps"][0]["children"][0]["session"] == "child"
    assert data["user_steps"][1]["session"] == "child"


def test_user_only_root_has_a_workflow_entry(tmp_path):
    native = _session("root", [_message("root", "waiting", 10, role="user")])
    data = workflow_navigation_data(_load(tmp_path, native))
    assert data["sessions"]["root"]["steps"] == []
    assert data["sessions"]["root"]["users"] == [0]
    assert data["user_steps"][0]["session"] == "root"


def test_unrecognized_sources_have_no_navigation_model():
    assert workflow_navigation_data(SimpleNamespace(raw={}, steps=[])) is None


def test_navigation_respects_the_native_workflow_step_limit(tmp_path, monkeypatch):
    monkeypatch.setattr(workflow_navigation_model, "MAX_STEPS", 1)
    child = _session("child", [_message("child", "answer", 20)], parent="root")
    native = _session("root", [_message("root", "launch", 10, _call("spawn", "child"))], children=[child])
    data = workflow_navigation_data(_load(tmp_path, native))
    assert data["sessions"]["child"]["steps"] == []
    assert data["sessions"]["child"]["steps_beyond_limit"] == 1
    assert data["sessions"]["child"]["callers"] == [{"step": 0, "call": "spawn"}]
    assert data["steps"][0]["children"][0]["session"] == "child"
    assert data["steps"][0]["children"][0]["status"] == "linked"


def test_child_remains_selectable_when_its_parent_step_is_beyond_limit(tmp_path, monkeypatch):
    monkeypatch.setattr(workflow_navigation_model, "MAX_STEPS", 1)
    child = _session("child", [_message("child", "answer", 10)], parent="root")
    native = _session("root", [_message("root", "launch", 20, _call("spawn", "child"))], children=[child])
    data = workflow_navigation_data(_load(tmp_path, native))
    assert data["sessions"]["root"]["steps_beyond_limit"] == 1
    assert data["sessions"]["child"]["steps"] == [0]
    assert data["sessions"]["child"]["callers"] == []


@pytest.mark.parametrize("other_target", ["unseen", None, ""])
def test_explicit_conflicting_target_prevents_unique_automatic_caller(tmp_path, other_target):
    child_a = _session("a", [_message("a", "work", 30)], parent="root")
    child_b = _session("b", [_message("b", "work", 31)], parent="root")
    native = _session("root", [
        _message("root", "first", 10, _call("open-a", "a"), _call("open-b", "b")),
        _message("root", "later", 20, _call("disputed", "a", sessionID=other_target), _call("anonymous", "")),
    ], children=[child_a, child_b])
    data = workflow_navigation_data(_load(tmp_path, native))
    assert data["sessions"]["a"]["callers"] == [{"step": 0, "call": "open-a"}]
    assert data["sessions"]["a"]["uncertain_caller"] is True
    assert data["sessions"]["b"]["uncertain_caller"] is False
    assert [edge["status"] for edge in data["steps"][1]["children"]] == ["ambiguous", "unconfirmed"]


def test_empty_call_id_uses_the_unique_rendered_part_position(tmp_path):
    child = _session("child", [_message("child", "work", 20)], parent="root")
    other = _call("before", "", tool="bash")
    other["type"] = "tool_call"
    spawn = _call("fallback", "child")
    spawn["callID"] = ""
    step = _message("root", "launch", 10, other, {"type": "text", "text": "Between tools"}, spawn)
    run = _load(tmp_path, _session("root", [step], children=[child]))
    data = workflow_navigation_data(run)
    parent = data["steps"][0]
    assert parent["tool_count"] == 2
    edge = parent["children"][0]
    assert edge["call"] == "part-fallback"
    assert edge["tool_ordinal"] == 1
    normalized_tools = [part for part in run.steps[0]["parts"] if part["type"] == "tool_call"]
    assert normalized_tools[edge["tool_ordinal"]]["part_id"] == edge["call"]
    assert normalized_tools[edge["tool_ordinal"]]["tool_id"] == ""


def test_duplicate_part_id_is_unusable_as_a_return_position(tmp_path):
    child = _session("child", [_message("child", "work", 20)], parent="root")
    spawn = _call("spawn", "child")
    other = _call("other", "", tool="bash")
    other["id"] = spawn["id"]
    step = _message("root", "launch", 10, other, spawn)
    data = workflow_navigation_data(_load(tmp_path, _session("root", [step], children=[child])))
    assert data["steps"][0]["children"][0]["status"] == "linked"
    assert data["steps"][0]["children"][0]["tool_ordinal"] is None
