import hashlib
import io
import json
import tarfile

import pytest

from trajviz_obs.errors import BridgeError
from trajviz_obs.paired_experiment_alignment import align_events
from trajviz_obs.paired_experiment_study import _trace, read_model_study


def _wire(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def _pack(directory, entries):
    with tarfile.open(directory / "private-trial-evidence.tar.gz", "w:gz") as archive:
        for name, value in entries:
            member = tarfile.TarInfo(name)
            member.size = len(value)
            archive.addfile(member, io.BytesIO(value))


def _request_fixture(directory):
    rows, evidence = [], []
    for arm, content, finish in (("baseline", "Edit the file", "stop"), ("variant", "Edit the file\nReview boundaries", "length")):
        trial = f"add-{arm}-1"
        body = {"model": "local", "messages": [{"role": "user", "content": content}], "temperature": 0}
        usage = {"total_tokens": 4 if arm == "baseline" else 9}
        rows.append({"trial_id": trial, "model": "local", "operation": "add", "task": "timer", "repeat": 1,
                     "source_repeat": 2, "execution_level": "request", "arm": arm, "requests": 1,
                     "request_sha256": hashlib.sha256(_wire(body)).hexdigest(), "model_returned": "local",
                     "finish_reason": finish, "pass": arm == "baseline", "usage": usage,
                     "grade": {"test_passed": 2 if arm == "baseline" else 1, "test_total": 2}, "controls": {
                         "initial_files_sha256": {"main.ts": "digest"}, "project_test_sha256": "project",
                         "independent_test_sha256": "independent", "temperature": 0, "max_tokens": 30,
                         "response_format": {"type": "json_object"},
                     }})
        response = {"model": "local", "choices": [{"message": {"content": f"{arm} reply"}, "finish_reason": finish}],
                    "usage": usage}
        evidence.extend([(f"request-level/trials/{trial}/request.json", _wire(body)),
                         (f"request-level/trials/{trial}/response.json", _wire(response))])
    (directory / "request-results.json").write_bytes(_wire(rows))
    return evidence, rows


def _agent_fixture(directory):
    pair = {"operation": "add", "task": "save", "repeat": 2}
    arm = {"passed": False, "failure": "model_check_not_executed", "assistant_steps": 2, "request_count": 2,
           "tests": {"passed": 1, "total": 2}, "native_total_tokens": 12, "elapsed_seconds": 1.01}
    row = {"model": "local", "baseline": arm, "variant": arm,
           "control_checks": {"identical_initial_files": True, "identical_system_prompt": True,
                              "non_prompt_wire_fields_equal": True}}
    (directory / "agent-results.json").write_bytes(_wire({"pairs": [{**pair, "models": [row]}]}))
    meta = {**pair, "historical_repeat": 2, "baseline": "save-baseline-2", "variant": "save-add-2"}
    entries = [("agent-level/plan.json", _wire({"pairs": [meta]}))]
    for strategy, trial, status in (("baseline", meta["baseline"], "completed"), ("add", meta["variant"], "error")):
        prefix = f"agent-level/local-alias/{trial}/"
        prompt = f"Restore the clock. {strategy}"
        result = {"task_id": pair["task"], "repeat": pair["repeat"], "trial_id": trial, "local_model": "local",
                  "arm": strategy, "prompt_sha256": hashlib.sha256(prompt.encode()).hexdigest(),
                  "passed": False, "failure": "model_check_not_executed", "captured_http_requests": 2,
                  "elapsed_seconds": 1.01}
        native = {"info": {"id": "main"}, "messages": [
            {"info": {"role": "user"}, "parts": [{"type": "text", "text": prompt}]},
            {"info": {"role": "assistant", "sessionID": "main", "agent": "agent", "finish": "tool-calls"}, "parts": [
                {"type": "tool", "tool": "experiment_edit", "state": {"status": status, "input": {"filePath": "model.ts"},
                                                                   "error": "Rejected" if status == "error" else ""}},
            ]},
            {"info": {"role": "assistant", "sessionID": "main", "agent": "agent", "finish": "stop"}, "parts": [
                {"type": "text", "text": f"{strategy} wrote this"},
            ]},
        ]}
        entries.extend([(prefix + "model-study-result.json", _wire(result)),
                        (prefix + "prompt.txt", prompt.encode()), (prefix + "native-export.json", _wire(native))])
    return entries


def test_model_study_connects_exact_responses_metrics_and_native_tool_outcomes(tmp_path):
    requests, _ = _request_fixture(tmp_path)
    _pack(tmp_path, requests + _agent_fixture(tmp_path))

    agent, request = read_model_study(tmp_path)["pairs"]

    assert agent["level"] == "agent"
    assert agent["variant"]["id"] == "save-add-2"
    assert agent["variant"]["prompt"] == "Restore the clock. add"
    assert agent["variant"]["response"] == "add wrote this"
    assert agent["variant"]["events"] == [
        {"step": 1, "agent": "agent", "scope": "main", "action": "edit", "phase": "Edit", "status": "error",
         "target": "model.ts", "detail": "Rejected"},
        {"step": 2, "agent": "agent", "scope": "main", "action": "finish", "phase": "Finish", "status": "stop",
         "detail": ""},
    ]
    assert request["level"] == "request"
    assert request["baseline"]["passed"] is True
    assert request["variant"]["prompt"] == "[user]\nEdit the file\nReview boundaries"
    assert request["variant"]["response"] == "variant reply"
    assert request["variant"]["tokens"] == 9
    assert request["variant"]["outcome"] == "Output limit reached"
    assert request["variant"]["events"] == []
    assert request["controls"]["recorded_request_settings_equal"] is True
    assert request["controls"]["non_prompt_wire_fields_equal"] is True


def test_flat_archives_keep_unlinked_children_distinct_and_preserve_the_main_response():
    raw = _wire({"info": {"id": "main"}, "messages": [
        {"info": {"role": "assistant", "sessionID": "main", "agent": "review", "finish": "stop"},
         "parts": [{"type": "text", "text": "Final task result"}]},
        {"info": {"role": "assistant", "sessionID": "child", "agent": "review", "finish": "stop"},
         "parts": [{"type": "text", "text": "Child result"}]},
    ]})
    baseline, response = _trace(raw, None, 2, "baseline")
    variant, _ = _trace(raw, None, 2, "variant")
    assert response == "Final task result"
    assert [row["relation"] for row in align_events(baseline, variant)] == [
        "same", "baseline_only", "variant_only",
    ]


def test_metrics_only_preserve_recorded_pairs_and_report_unavailable_evidence(tmp_path):
    _request_fixture(tmp_path)
    _agent_fixture(tmp_path)
    agent, request = read_model_study(tmp_path)["pairs"]
    assert agent["controls"]["identical_initial_files"] is True
    assert agent["variant"]["id"].endswith("-variant")
    assert request["controls"]["identical_graders"] is True
    assert request["controls"]["recorded_request_settings_equal"] is True
    assert request["controls"]["non_prompt_wire_fields_equal"] is None
    assert request["variant"]["tokens"] == 9
    for pair in (agent, request):
        assert pair["variant"]["prompt"] is None
        assert pair["variant"]["response"] is None
        assert pair["variant"]["events"] == []


def test_request_wire_fields_require_both_archived_bodies(tmp_path):
    entries, rows = _request_fixture(tmp_path)
    variant_path = f'request-level/trials/{rows[1]["trial_id"]}/request.json'
    updated = []
    for name, raw in entries:
        if name == variant_path:
            body = json.loads(raw)
            body["top_p"] = 0.5
            raw = _wire(body)
            rows[1]["request_sha256"] = hashlib.sha256(raw).hexdigest()
        updated.append((name, raw))
    (tmp_path / "request-results.json").write_bytes(_wire(rows))
    _pack(tmp_path, updated)
    pair, = read_model_study(tmp_path)["pairs"]
    assert pair["controls"]["recorded_request_settings_equal"] is True
    assert pair["controls"]["non_prompt_wire_fields_equal"] is False

    _pack(tmp_path, [(name, raw) for name, raw in updated if name != variant_path])
    pair, = read_model_study(tmp_path)["pairs"]
    assert pair["controls"]["recorded_request_settings_equal"] is True
    assert pair["controls"]["non_prompt_wire_fields_equal"] is None


def test_study_rejects_ambiguous_pairs_or_mismatched_archive_evidence(tmp_path):
    requests, rows = _request_fixture(tmp_path)
    rows[1]["source_repeat"] += 1
    (tmp_path / "request-results.json").write_bytes(_wire(rows))
    with pytest.raises(BridgeError, match="different historical repeats"):
        read_model_study(tmp_path)

    requests, _ = _request_fixture(tmp_path)
    _pack(tmp_path, requests + [requests[0]])
    with pytest.raises(BridgeError, match="duplicate or invalid evidence"):
        read_model_study(tmp_path)

    wrong_wire_body = _wire({"model": "local", "messages": [{"role": "user", "content": "wrong trial"}]})
    _pack(tmp_path, [(requests[0][0], wrong_wire_body), *requests[1:]])
    with pytest.raises(BridgeError, match="request digest"):
        read_model_study(tmp_path)

    entries = _agent_fixture(tmp_path)
    index = next(index for index, (name, _) in enumerate(entries) if name.endswith("native-export.json"))
    name, raw = entries[index]
    changed = json.loads(raw)
    changed["messages"][0]["parts"][0]["text"] = "A different trial's prompt"
    entries[index] = (name, _wire(changed))
    _pack(tmp_path, requests + entries)
    with pytest.raises(BridgeError, match="does not start with its recorded prompt"):
        read_model_study(tmp_path)


def test_native_trial_projects_only_observed_counts_even_when_inputs_claim_success():
    observation = {"observed": True, "source_unchanged": True, "passed": False,
                   "counts": {"pass": 0, "fail": 1, "tests": 1}, "failures": ["private failure"]}
    raw = _wire({"info": {"id": "main"}, "messages": [
        {"info": {"role": "assistant", "sessionID": "main", "finish": "tool-calls"},
         "parts": [{"type": "tool", "tool": "experiment_check",
                    "state": {"status": "completed", "input": {"passed": True}, "output": json.dumps(observation)}}]},
        {"info": {"role": "assistant", "sessionID": "main", "finish": "stop"},
         "parts": [{"type": "text", "text": "Task complete.", "synthetic": True}]},
    ]})
    events, reply = _trace(raw, None, 2, "trial")
    assert reply is None
    assert events[0]["observations"] == [{"kind": "test", "status": "failed", "passed": 0, "total": 1}]
    assert "private failure" not in str(events)
    opposite = [{**events[0], "observations": [{"kind": "test", "status": "passed", "passed": 1, "total": 1}]}]
    assert align_events(events, opposite)[0]["relation"] == "changed"
