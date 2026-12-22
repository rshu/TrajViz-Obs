"""Read the local Prompt Evolution model study and its optional evidence archive."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import tarfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, BinaryIO

from .errors import BridgeError
from .paired_experiment import MAX_TEXT
from .paired_experiment_alignment import MAX_PAIRED_EVENTS

_MAX_SUMMARY_BYTES = 4 * 1024 * 1024
_MAX_ARCHIVE_BYTES = 24 * 1024 * 1024
_MAX_ARCHIVE_EXPANDED_BYTES = 128 * 1024 * 1024
_MAX_EVIDENCE_BYTES = 24 * 1024 * 1024
_MAX_MEMBER_BYTES = 2 * 1024 * 1024
_MAX_MEMBERS = 4096
_COMPONENT = r"[A-Za-z0-9][A-Za-z0-9._-]{0,159}"
_REQUEST_MEMBER = re.compile(rf"request-level/trials/{_COMPONENT}/(?:request|response)\.json\Z")
_AGENT_MEMBER = re.compile(
    rf"agent-level/{_COMPONENT}/{_COMPONENT}/(?:model-study-result\.json|native-export\.json|prompt\.txt)\Z"
)
_PHASES = {
    "experiment_read": "Inspect",
    "experiment_edit": "Edit",
    "experiment_check": "Verify",
}


def _fail(message: str) -> None:
    raise BridgeError("paired_experiment_study", message)


@contextmanager
def _input(path: Path, limit: int) -> Iterator[BinaryIO | None]:
    """Open only explicit local regular files, without following file links."""
    try:
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    except FileNotFoundError:
        yield None
        return
    except OSError:
        _fail(f"The model study could not read {path.name}.")
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            _fail(f"{path.name} is not a readable model study file within the size limit.")
        yield stream


def _json(raw: bytes, name: str) -> Any:
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeError, ValueError, RecursionError):
        _fail(f"{name} does not contain valid model study JSON.")


def _summary(directory: Path, name: str) -> Any:
    with _input(directory / name, _MAX_SUMMARY_BYTES) as stream:
        if stream is None:
            return None
        raw = stream.read(_MAX_SUMMARY_BYTES + 1)
        if len(raw) > _MAX_SUMMARY_BYTES:
            _fail(f"{name} exceeds the model study size limit.")
        return _json(raw, name)


def _archive(directory: Path) -> dict[str, bytes]:
    result: dict[str, bytes] = {}
    with _input(directory / "private-trial-evidence.tar.gz", _MAX_ARCHIVE_BYTES) as stream:
        if stream is None:
            return result
        expanded = retained = 0
        try:
            with tarfile.open(fileobj=stream, mode="r|gz") as archive:
                for offset, member in enumerate(archive, 1):
                    expanded += member.size
                    if offset > _MAX_MEMBERS or expanded > _MAX_ARCHIVE_EXPANDED_BYTES or member.size < 0:
                        _fail("The private trial archive exceeds the supported size.")
                    name = member.name
                    if name != "agent-level/plan.json" and not (
                        _REQUEST_MEMBER.fullmatch(name) or _AGENT_MEMBER.fullmatch(name)
                    ):
                        continue
                    retained += member.size
                    if retained > _MAX_EVIDENCE_BYTES or member.size > _MAX_MEMBER_BYTES:
                        _fail("The selected trial evidence exceeds the supported size.")
                    if not member.isfile() or member.issparse() or name in result:
                        _fail("The private trial archive contains duplicate or invalid evidence entries.")
                    payload = archive.extractfile(member)
                    if payload is None:
                        _fail("The private trial archive could not read a trial record.")
                    with payload:
                        result[name] = payload.read()
        except (OSError, EOFError, tarfile.TarError):
            _fail("The private trial archive is not a readable gzip tar archive.")
    return result


def _dict(value: Any, field: str) -> dict:
    if not isinstance(value, dict):
        _fail(f"The model study has an invalid {field}.")
    return value


def _array(value: Any, field: str) -> list:
    if not isinstance(value, list):
        _fail(f"The model study has an invalid {field}.")
    return value


def _identity(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 160 or any(ord(c) < 32 for c in value):
        _fail(f"The model study has an invalid {field}.")
    return value


def _trial_id(value: Any) -> str:
    identity = _identity(value, "trial ID")
    if not re.fullmatch(_COMPONENT, identity):
        _fail("The model study has an invalid trial ID.")
    return identity


def _repeat(value: Any) -> int:
    if type(value) is not int or value < 1:
        _fail("The model study has an invalid repeat number.")
    return value


def _content(value: str | None) -> str | None:
    if value is not None and len(value) > MAX_TEXT:
        _fail("An archived prompt or response exceeds the comparison size limit.")
    return value


def _as_text(value: Any) -> str | None:
    return value if isinstance(value, str) else None


def _positive_count(value: Any) -> int | None:
    return value if type(value) is int and value >= 0 else None


def _number(value: Any) -> int | float | None:
    return value if type(value) in (int, float) and 0 <= value < float("inf") else None


def _checks(passed: Any, total: Any) -> dict | None:
    if _positive_count(passed) is not None and _positive_count(total) is not None and passed <= total:
        return {"passed": passed, "total": total}
    return None


def _arm(
    identity: str,
    *,
    metrics: dict,
    prompt: str | None = None,
    response: str | None = None,
    events: list[dict] | None = None,
) -> dict:
    return {
        "id": identity,
        "prompt": _content(prompt),
        "response": _content(response),
        **metrics,
        "events": events if events is not None else [],
    }


def _model_settings_match(left: dict, right: dict, names: tuple[str, ...]) -> bool | None:
    if any(left.get(key) is None or right.get(key) is None for key in names):
        return None
    return all(left[key] == right[key] for key in names)


def _request_metrics(row: dict) -> dict:
    grade = _dict(row.get("grade") or {}, "request grade")
    delivery = _dict(row.get("delivery") or {}, "request delivery")
    usage = _dict(row.get("usage") or {}, "request token counts")
    disposition = next(filter(None, (_as_text(delivery.get("failure_stage")), _as_text(grade.get("failure")))), None)
    finish = _as_text(row.get("finish_reason"))
    notes = [_finding(disposition)] if disposition else []
    if finish in {"length", "max_tokens"}:
        notes.append("Output limit reached")
    if delivery.get("edits_applied") is False:
        notes.append("No edit applied")
        initial = _dict(_dict(row.get("controls") or {}, "request control settings").get("initial_files_sha256")
                        or {}, "initial file hashes")
        digest = initial.get("entry/src/main/ets/model/CountdownModel.ts")
        if digest and digest == grade.get("final_model_sha256"):
            notes.append("Checks on unchanged source")
    return {
        "passed": row["pass"] if type(row.get("pass")) is bool else None,
        "outcome": " · ".join(notes) or None,
        "checks": _checks(grade.get("test_passed"), grade.get("test_total")),
        "requests": _positive_count(row.get("requests")),
        "tokens": _positive_count(usage.get("total_tokens")),
        "elapsed_seconds": _number(row.get("elapsed_seconds")),
        "cost_usd": _number(row.get("reference_cost_usd")),
    }


def _request_evidence(row: dict, archive: dict[str, bytes]) -> tuple[dict | None, str | None, str | None]:
    identity = _trial_id(row["trial_id"])
    prefix = f"request-level/trials/{identity}/"
    raw = archive.get(prefix + "request.json")
    request = prompt = None
    if raw is not None:
        request = _dict(_json(raw, "archived request"), "archived request")
        wire = json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if request.get("model") != row["model"] or hashlib.sha256(wire).hexdigest() != row.get("request_sha256"):
            _fail("An archived request does not match its trial model and request digest.")
        blocks = []
        for message in _array(request.get("messages"), "request messages"):
            message = _dict(message, "request message")
            if message.keys() == {"role", "content"} and isinstance(message["content"], str):
                role = _identity(message["role"], "request message role")
                blocks.append(f"[{role}]\n{message['content']}")
            else:
                blocks.append(json.dumps(message, ensure_ascii=False, indent=2))
        prompt = "\n\n".join(blocks)
    raw = archive.get(prefix + "response.json")
    response = None
    if raw is not None:
        envelope = _dict(_json(raw, "archived response"), "archived response")
        choices = envelope.get("choices")
        if isinstance(choices, list) and len(choices) == 1:
            choice = _dict(choices[0], "response choice")
            message = _dict(choice.get("message") or {}, "response message")
            recorded = {"model": row.get("model_returned"), "usage": row.get("usage"),
                        "finish_reason": row.get("finish_reason")}
            observed = {"model": envelope.get("model"), "usage": envelope.get("usage"),
                        "finish_reason": choice.get("finish_reason")}
            if any(value is not None and observed[key] != value for key, value in recorded.items()):
                _fail("An archived response does not match its recorded trial metadata.")
            response = _as_text(message.get("content"))
    return request, prompt, response


def _pair_header(level: str, key: tuple[str, str, str, int]) -> dict:
    operation, task, model, repeat = key
    # Each field can legally contain punctuation. The digest keeps the generated
    # identifier unambiguous across model/task names and stable across loads.
    serial = json.dumps([level, *key], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    pair_id = f"{level}-{hashlib.sha256(serial).hexdigest()[:24]}"
    return {"id": pair_id, "task": task, "operation": operation, "model": model, "level": level, "repeat": repeat,
            "prompt_scope": "request_messages" if level == "request" else "submitted_prompt"}


def _request_pairs(summary: Any, archive: dict[str, bytes]) -> list[dict]:
    groups: dict[tuple[str, str, str, int], dict[str, dict]] = {}
    trial_ids: set[str] = set()
    for row in _array(summary, "request results"):
        row = _dict(row, "request result")
        if row.get("execution_level") != "request" or row.get("arm") not in ("baseline", "variant"):
            _fail("A request trial has an invalid execution level or arm.")
        key = tuple(_identity(row.get(k), k) for k in ("operation", "task", "model")) + (_repeat(row.get("repeat")),)
        identity = _trial_id(row.get("trial_id"))
        group = groups.setdefault(key, {})
        if identity in trial_ids or row["arm"] in group:
            _fail("The model study has duplicate request trials or pairing arms.")
        trial_ids.add(identity)
        group[row["arm"]] = row

    pairs = []
    for key, group in groups.items():
        if set(group) != {"baseline", "variant"}:
            _fail("A recorded request pair is missing its baseline or variant.")
        a, b = group["baseline"], group["variant"]
        if _repeat(a.get("source_repeat")) != _repeat(b.get("source_repeat")):
            _fail("A recorded request pair refers to different historical repeats.")
        a_controls = _dict(a.get("controls") or {}, "request control settings")
        b_controls = _dict(b.get("controls") or {}, "request control settings")
        a_body, a_prompt, a_response = _request_evidence(a, archive)
        b_body, b_prompt, b_response = _request_evidence(b, archive)
        settings = _model_settings_match(a_controls, b_controls, ("temperature", "max_tokens", "response_format"))
        same_wire_fields = None
        if a_body is not None and b_body is not None:
            same_wire_fields = {k: v for k, v in a_body.items() if k != "messages"} == {
                k: v for k, v in b_body.items() if k != "messages"
            }
        pairs.append({
            **_pair_header("request", key),
            "controls": {
                "identical_initial_files": _model_settings_match(a_controls, b_controls, ("initial_files_sha256",)),
                "identical_graders": _model_settings_match(
                    a_controls, b_controls, ("project_test_sha256", "independent_test_sha256")
                ),
                "recorded_request_settings_equal": settings,
                "non_prompt_wire_fields_equal": same_wire_fields,
            },
            "baseline": _arm(a["trial_id"], metrics=_request_metrics(a), prompt=a_prompt, response=a_response),
            "variant": _arm(b["trial_id"], metrics=_request_metrics(b), prompt=b_prompt, response=b_response),
        })
    return pairs


def _plan(archive: dict[str, bytes]) -> dict[tuple[str, str, int], tuple[str, str]]:
    raw = archive.get("agent-level/plan.json")
    if raw is None:
        return {}
    data = _dict(_json(raw, "archived agent plan"), "agent plan")
    index = {}
    for row in _array(data.get("pairs"), "agent plan pairs"):
        row = _dict(row, "agent plan pair")
        key = (_identity(row.get("operation"), "operation"), _identity(row.get("task"), "task"),
               _repeat(row.get("historical_repeat")))
        a, b = (_trial_id(row.get(arm)) for arm in ("baseline", "variant"))
        if a == b or key in index:
            _fail("The archived agent plan has ambiguous pairing arms.")
        index[key] = (a, b)
    return index


def _agent_runs(archive: dict[str, bytes]) -> dict[tuple[str, str], tuple[str, dict]]:
    runs = {}
    for name, raw in archive.items():
        if not name.endswith("/model-study-result.json"):
            continue
        data = _dict(_json(raw, "archived agent result"), "archived agent result")
        trial = _trial_id(data.get("trial_id"))
        model = _identity(data.get("local_model"), "agent model")
        prefix = name.removesuffix("model-study-result.json")
        if prefix.split("/")[-2] != trial or (model, trial) in runs:
            _fail("The private archive contains ambiguous agent trial records.")
        runs[model, trial] = (prefix, data)
    return runs


def _trace(raw: bytes, prompt: str | None, expected_steps: int | None, trial_id: str) -> tuple[list[dict], str | None]:
    from .workflow_checks import check_results

    report = _dict(_json(raw, "archived agent trace"), "archived agent trace")
    session_id = _dict(report.get("info") or {}, "native session info").get("id")
    events, final_response = [], None
    steps = _array(report.get("messages"), "native steps")
    assistant_count = 0
    first_prompt = None
    for step, record in enumerate(steps):
        record = _dict(record, "native step")
        info = _dict(record.get("info"), "native step info")
        role = info.get("role")
        if role not in ("user", "assistant"):
            continue
        parts = [_dict(part, "native step part") for part in _array(record.get("parts"), "native step parts")]
        text = "\n".join(part["text"] for part in parts if part.get("type") == "text"
                         and isinstance(part.get("text"), str) and (role == "user" or not part.get("synthetic")))
        if role == "user":
            if first_prompt is None:
                first_prompt = text
            continue
        assistant_count += 1
        agent = _as_text(info.get("agent")) or "Unknown agent"
        owner = _as_text(info.get("sessionID"))
        finish = _as_text(info.get("finish"))
        if session_id and owner == session_id:
            scope = "main"
            final_response = (text or None) if finish != "tool-calls" else None
        else:
            # The archived flat export has no verified cross-run child correspondence.
            local_scope = json.dumps([trial_id, owner or step]).encode("utf-8")
            scope = "unlinked/" + hashlib.sha256(local_scope).hexdigest()[:24]
        source = {"step": step, "agent": agent[:160], "scope": scope}
        tools = [part for part in parts if part.get("type") == "tool"]
        for tool in tools:
            raw_action = _identity(tool.get("tool"), "tool name")
            phase = _PHASES.get(raw_action)
            state = _dict(tool.get("state"), "tool state")
            status = _as_text(state.get("status")) or "unknown"
            args = _dict(state.get("input") or {}, "tool arguments")
            target = _as_text(args.get("filePath")) or _as_text(args.get("command"))
            detail = _as_text(state.get("error")) or _as_text(state.get("title")) or ""
            event = {
                **source,
                "action": raw_action.removeprefix("experiment_") if phase else raw_action,
                "status": status[:160],
                "detail": detail[:1400],
            }
            if phase:
                event["phase"] = phase
            if target:
                event["target"] = target[:500]
            # Tool inputs can contain model-supplied success flags. Only
            # project parsed results, never arguments or raw output.
            observed = [{k: check[k] for k in ("kind", "status", "passed", "total")}
                        for check in check_results(tool) if check["kind"] in ("test", "build")]
            if observed:
                event["observations"] = observed
            events.append(event)
        if not tools and (finish or text):
            event = {**source, "action": "finish" if finish else "response", "status": finish or "recorded",
                     "detail": ""}
            if finish and finish != "tool-calls":
                event["phase"] = "Finish"
            events.append(event)
        if len(events) > MAX_PAIRED_EVENTS:
            _fail("An archived agent trace exceeds the comparison event limit.")
    if expected_steps is not None and assistant_count != expected_steps:
        _fail("An archived agent trace does not match its recorded assistant step count.")
    if prompt is not None and assistant_count and first_prompt != prompt:
        # The DevEco study's CLI receives a quoted, multiline string.
        quoted = json.dumps(prompt, ensure_ascii=False).replace("\\n", "\n")
        if first_prompt != quoted:
            _fail("An archived agent trace does not start with its recorded prompt.")
    return events, final_response


def _finding(reason: str | None) -> str | None:
    names = {
        "invalid_edit_response": "Invalid edit response",
        "behavioral_tests": "Behavioral tests failed",
        "model_check_not_executed": "Agent finished without running a check",
        "edit_tool_rejected_without_check": "Edit rejected and no agent check ran",
    }
    return names.get(reason, reason.replace("_", " ").capitalize()) if reason else None


def _agent_metrics(arm: dict) -> dict:
    tests = _dict(arm.get("tests") or {}, "agent grade")
    return {
        "passed": arm["passed"] if type(arm.get("passed")) is bool else None,
        "outcome": _finding(_as_text(arm.get("failure"))),
        "checks": _checks(tests.get("passed"), tests.get("total")),
        "requests": _positive_count(arm.get("request_count")),
        "tokens": _positive_count(arm.get("native_total_tokens")),
        "elapsed_seconds": _number(arm.get("elapsed_seconds")),
        "cost_usd": None,
    }


def _agent_arm(
    identity: str, summary: dict, archived: tuple[str, dict] | None, *,
    metadata: dict, strategy: str, archive: dict[str, bytes],
) -> dict:
    metrics = _agent_metrics(summary)
    prompt = response = events = None
    if archived is not None:
        prefix, result = archived
        if (result.get("task_id") != metadata["task"] or result.get("repeat") != metadata["repeat"]
                or result.get("arm") != strategy or result.get("local_model") != metadata["model"]):
            _fail("An archived agent result does not match its recorded pair.")
        for actual, expected in (("passed", metrics["passed"]), ("failure", _as_text(summary.get("failure"))),
                                 ("captured_http_requests", metrics["requests"]), ("elapsed_seconds", metrics["elapsed_seconds"])):
            if expected is not None and result.get(actual) != expected:
                _fail("An archived agent result disagrees with the trial outcome summary.")
        raw_prompt = archive.get(prefix + "prompt.txt")
        if raw_prompt is not None:
            if hashlib.sha256(raw_prompt).hexdigest() != result.get("prompt_sha256"):
                _fail("An archived agent prompt does not match its recorded digest.")
            try:
                prompt = raw_prompt.decode("utf-8")
            except UnicodeError:
                _fail("An archived agent prompt is not valid UTF-8.")
        raw_export = archive.get(prefix + "native-export.json")
        if raw_export is not None:
            events, response = _trace(raw_export, prompt, _positive_count(summary.get("assistant_steps")), identity)
    return _arm(identity, metrics=metrics, prompt=prompt, response=response, events=events)


def _agent_pairs(summary: Any, archive: dict[str, bytes]) -> list[dict]:
    plan = _plan(archive)
    runs = _agent_runs(archive)
    pairs, ids = [], set()
    for row in _array(_dict(summary, "agent results").get("pairs"), "agent pairs"):
        row = _dict(row, "agent pair")
        operation, task = (_identity(row.get(key), key) for key in ("operation", "task"))
        repeat = _repeat(row.get("repeat"))
        trial_ids = plan.get((operation, task, repeat))
        if plan and trial_ids is None:
            _fail("A recorded agent pair is absent from the archived trial plan.")
        for model_row in _array(row.get("models"), "agent pair models"):
            model_row = _dict(model_row, "agent pair model")
            model = _identity(model_row.get("model"), "model")
            header = _pair_header("agent", (operation, task, model, repeat))
            if header["id"] in ids:
                _fail("The model study contains duplicate agent pairs.")
            ids.add(header["id"])
            controls = _dict(model_row.get("control_checks") or {}, "agent control checks")
            a_id, b_id = trial_ids if trial_ids else (header["id"] + "-baseline", header["id"] + "-variant")
            pairs.append({
                **header,
                "controls": {
                    key: controls[key] if type(controls.get(key)) is bool else None
                    for key in ("identical_initial_files", "identical_system_prompt", "non_prompt_wire_fields_equal")
                },
                "baseline": _agent_arm(a_id, _dict(model_row.get("baseline") or {}, "baseline result"),
                                       runs.get((model, a_id)), metadata=header, strategy="baseline", archive=archive),
                "variant": _agent_arm(b_id, _dict(model_row.get("variant") or {}, "variant result"),
                                      runs.get((model, b_id)), metadata=header, strategy=operation, archive=archive),
            })
    return pairs


def read_model_study(directory: Path) -> dict:
    """Read recorded pairs, with prompts and observed actions when local evidence exists."""
    request = _summary(directory, "request-results.json")
    agent = _summary(directory, "agent-results.json")
    if request is None and agent is None:
        _fail("The directory does not contain request-results.json or agent-results.json.")
    archive = _archive(directory)
    pairs = _agent_pairs(agent, archive) if agent is not None else []
    if request is not None:
        pairs.extend(_request_pairs(request, archive))
    if not pairs:
        _fail("The model study does not contain recorded pairs.")
    return {"schema_version": 1, "pairs": pairs}
