"""Compare a recorded agent's final statement with its own trial's observations."""

from __future__ import annotations

import json

from .paired_experiment import _unique_keys
from .workflow_verification import claim_scope, counts_supported, extract_claim, test_targets


def _statement(arm: dict) -> tuple[int | None, str] | None:
    """Read a final reply or a matching structured transcript, never a tool argument."""
    response = (arm.get("response") or "").strip()
    if not response:
        return None
    events = [event for event in arm.get("events", []) if event.get("scope") == "main"]
    if arm.get("events") and not events:
        return None  # The response cannot be linked to the root agent.
    step = None
    if events:
        last = events[-1]
        if last["action"] != "finish" or last["status"] not in {"stop", "completed", "end_turn"}:
            return None
        step = last["step"]
        if len(events) > 1 and events[-2]["step"] == step:
            return None  # Ambiguous final step.
    if not response.startswith(("[", "{")):
        return step, response

    # An embedded transcript must agree with the recorded main-agent finish.
    try:
        messages = json.loads(response, object_pairs_hook=_unique_keys)
    except (ValueError, RecursionError):
        return None
    if step is None or not isinstance(messages, list) or not messages:
        return None
    message = messages[-1]
    if (not isinstance(message, dict) or type(message.get("step")) is not int or
            message["step"] != step or message.get("finish") != events[-1]["status"] or
            message.get("role", "assistant") != "assistant" or message.get("scope", "main") != "main"):
        return None
    if any(isinstance(row, dict) and row.get("step") == step and row.get("scope", "main") == "main"
           for row in messages[:-1]):
        return None
    parts = message.get("parts")
    if not isinstance(parts, list):
        return None
    texts = [part["text"] for part in parts if isinstance(part, dict) and part.get("type") == "text"
             and not part.get("synthetic") and isinstance(part.get("text"), str)]
    text = "\n".join(texts)
    try:
        text.encode("utf-8")
    except UnicodeError:
        return None
    return step, text


def _verdict(arm: dict, kind: str) -> tuple[str, str]:
    """Use final grades and stage results only. A completed tool is never a pass."""
    stages = arm.get("downstream") or {}
    if kind in {"build", "edit"}:
        stage = "build" if kind == "build" else "source"
        status = stages.get(stage, {}).get("status")
        return {"pass": "verified", "fail": "contradicted"}.get(status, "unverified"), stage

    checks = arm.get("checks")
    behavior = stages.get("behavior", {}).get("status")
    measured = checks and checks["total"] > 0
    if behavior == "fail" or (measured and checks["passed"] < checks["total"]):
        return "contradicted", "behavior"
    if (not measured and behavior != "pass") or behavior in {"blocked", "not_run"}:
        return "unverified", "behavior"
    if kind == "task":
        if arm.get("passed") is False:
            return "contradicted", "grade"
        for stage in ("source", "build", "launch", "interaction"):
            if stages.get(stage, {}).get("status") == "fail":
                return "partial", stage
        if arm.get("passed") is not True:
            return "partial", "behavior"
    return "verified", "behavior"


def evaluate_completion(arm: dict) -> dict | None:
    """Derive a scoped verdict without modifying the portable study or its grade."""
    statement = _statement(arm)
    if not statement:
        return None
    step, text = statement
    claim = extract_claim(text)
    if not claim:
        return None
    verdict, evidence = _verdict(arm, claim["kind"])
    required = claim_scope(claim)
    if "interaction" in required:
        status = (arm.get("downstream") or {}).get("interaction", {}).get("status")
        # A recorded interaction does not establish all UI/device assertions.
        verdict = {"pass": "partial", "fail": "contradicted"}.get(status, "unverified")
        evidence = "interaction"
    elif "build" in required and claim["kind"] in {"test", "task"}:
        build, _ = _verdict(arm, "build")
        if build == "contradicted":
            verdict, evidence = build, "build"
        elif build != "verified" and verdict == "verified":
            verdict, evidence = "partial", "build"
    if claim["kind"] in {"task", "test"} and verdict == "verified":
        checks = arm.get("checks")
        observed = {(checks["passed"], checks["total"])} if checks else set()
        # A broad task statement can itself assert a particular test count.
        if test_targets(claim["text"]) or not counts_supported(claim["text"], observed):
            verdict = "partial"
    return {**claim, "step": step, "verdict": verdict, "evidence": evidence}


def backtrace_events(arm: dict) -> list[tuple[int, str]]:
    """Link to prior main-agent actions in this turn by event position.

    Multiple calls can occupy one step. These positions describe the recorded
    route to the reply, independent of the final artifact's grade.
    """
    events = arm.get("events") or []
    route = []
    seen = set()
    for index in reversed(range(len(events))):
        event = events[index]
        if event.get("scope") != "main":
            continue
        action = event["action"].strip().casefold()
        if action in ("finish", "user"):
            if route or action == "user":
                break
            route.append((index, "finish"))
            continue
        if not route:
            return []  # The main agent has no recorded final step.
        if any(row["status"] == "failed" for row in event.get("observations", [])):
            kind = "failed_check"
        elif event["status"].strip().casefold() in {"error", "failed", "rejected"}:
            kind = "failed_edit" if action in ("edit", "write") else "tool_error"
        elif event.get("observations") or action in ("check", "test", "verify", "build"):
            kind = "check"
        elif action in ("edit", "write"):
            kind = "edit"
        elif action == "read":
            kind = "read"
        else:
            continue
        if kind not in seen:
            route.append((index, kind))
            seen.add(kind)
    return route
