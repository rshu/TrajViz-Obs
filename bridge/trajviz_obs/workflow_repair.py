"""Visible repair outcomes for one isolated experiment turn, independent of prose claims."""

from __future__ import annotations

import json
from pathlib import PurePosixPath

from .deveco import _dict
from .workflow_checks import check_results


def _output(state: dict) -> dict:
    value = state.get("output")
    if (state.get("status") != "completed" or _dict(state.get("metadata")).get("truncated") is not False
            or not isinstance(value, str) or len(value) > 512 * 1024):
        return {}
    try:
        return _dict(json.loads(value))
    except (ValueError, RecursionError):
        return {}


def _visible(part: dict, data: dict, task: str | None) -> str:
    """The controlled runner reports one required visible test. Ignore model-supplied tool inputs."""
    counts = _dict(data.get("counts"))
    failures = data.get("failures")
    if (data.get("observed") is not True or data.get("source_unchanged") is not True
            or data.get("timed_out") or data.get("timeout") or not isinstance(failures, list)
            or (task and failures and failures != [f"{task}: specified behavior"])
            or any(type(v) is not int for v in counts.values())
            or _dict(part["state"].get("metadata")).get("exit") not in (None, 0)):
        return "unknown"
    for passed, status in ((True, "passed"), (False, "failed")):
        expected = {"tests": 1, "pass": int(passed), "fail": int(not passed), "cancelled": 0, "skipped": 0, "todo": 0}
        if (counts == expected and data.get("passed") is passed and len(failures) == expected["fail"]
                and all(isinstance(f, str) and f.strip() for f in failures)
                and [row["status"] for row in check_results(part)] == [status]):
            return status
    return "unknown"


def repair_observation(messages: list, *, task: str | None = None) -> dict:
    """Fold the closed experiment tool stream. Never infer success from a stop or missing events.

    The step pointer is a raw message position. Keep edit_target private to the offline file audit.
    A rejected replacement known to have failed before writing preserves the previous observation.
    """
    unknown = {"status": "unknown", "count": 0, "edited": False, "edit_target": None, "reliable": False}
    if not messages or _dict(_dict(messages[0]).get("info")).get("role") != "user":
        return unknown
    session = messages[0]["info"].get("sessionID")
    ids, calls, targets, results = set(), set(), set(), []
    for index, message in enumerate(messages):
        info = _dict(_dict(message).get("info"))
        mid = info.get("id")
        if (not session or info.get("sessionID") != session or not isinstance(mid, str) or not mid or mid in ids
                or info.get("role") != ("assistant" if index else "user") or not isinstance(message.get("parts"), list)):
            return unknown
        ids.add(mid)
        batch = []
        writes = []
        for part in message["parts"]:
            if not isinstance(part, dict):
                return unknown
            if part.get("type") != "tool":
                continue
            call, tool, state = part.get("callID"), part.get("tool"), _dict(part.get("state"))
            if (not index or not isinstance(call, str) or not call or call in calls
                    or part.get("messageID") != mid or part.get("sessionID") != session):
                return unknown
            calls.add(call)
            if tool == "experiment_read":
                continue
            if tool == "experiment_edit":
                if state.get("status") == "error" and state.get("error") in (
                        "Expected exactly one literal match", "Replacement exceeds focused scope"):
                    continue
                receipt = _output(state)
                path = receipt.get("edited")
                if (not isinstance(path, str) or not path or path != _dict(state.get("input")).get("filePath")
                        or PurePosixPath(path).is_absolute() or ".." in PurePosixPath(path).parts
                        or type(receipt.get("replacements")) is not int or receipt["replacements"] != 1):
                    return unknown
                writes.append(path)
            elif tool == "experiment_check":
                batch.append((_visible(part, _output(state), task), index))
            else:
                return unknown
        if writes:
            targets.update(writes)
            results.clear()
            if batch or len(writes) > 1 or len(targets) > 1:
                return unknown
        results.extend(batch)
    outcomes = {status for status, _ in results}
    valid = len(outcomes) <= 1 and "unknown" not in outcomes
    return {"status": results[-1][0] if results and valid else "unknown",
            "count": len(results), "position": results[-1][1] if results and valid else None,
            "edited": bool(targets), "edit_target": next(iter(targets), None), "reliable": valid}


def attach_repair(rows: list, steps: dict, messages: list) -> None:
    """Show a scoped signal at the endpoint, including when the assistant never made a claim."""
    if (not rows or len(rows) != len(messages) or rows[-1][0] not in steps
            or any(row[4] is not message for row, message in zip(rows, messages))):
        return
    observation = repair_observation(messages)
    if not observation["reliable"] or not (observation["count"] or observation["edited"]):
        return
    position = observation["position"]
    result = steps[rows[-1][0]].setdefault("verification", {})
    result["repair"] = {"status": observation["status"], "count": observation["count"],
                        "step": rows[position][0] if position is not None else None}
