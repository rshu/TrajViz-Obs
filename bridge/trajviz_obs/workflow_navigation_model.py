"""Compact navigation data for the DevEco steps already loaded in Workflow."""

from __future__ import annotations

import json
from collections import Counter
from typing import Any

from agent_trajviz import Trajectory
from agent_trajviz.insight.session import MAX_STEPS

from .deveco import _SPAWN_TOOLS, NATIVE_KEY, _dict, is_native


def _identity(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _capture_sessions(source: dict) -> dict[str, tuple[str | None, dict]]:
    """Index the native session tree, including children the normalizer did not admit."""
    sessions: dict[str, tuple[str | None, dict]] = {}
    remaining = [(None, source)]
    while remaining:
        parent, document = remaining.pop()
        if not is_native(document):
            continue
        info = _dict(document.get("session"))
        session = _identity(info.get("id"))
        if not session or session in sessions:
            continue
        sessions[session] = (parent, info)
        children = document.get("children")
        if isinstance(children, list):
            remaining.extend((session, child) for child in reversed(children))
    return sessions


def _workflow_rows(steps: list[dict], messages: list, sessions: dict):
    """Match each assistant card to the same native message used by Workflow."""
    rows = []
    for step in steps:
        session = _identity(step.get("session_id"))
        message_id = _identity(step.get("id")) or _identity(step.get("message_id"))
        index, position = step.get("index"), step.get("raw_index")
        if (
            step.get("role") != "assistant" or session not in sessions or not message_id
            or type(index) is not int or index < 0 or type(position) is not int or not 0 <= position < len(messages)
        ):
            continue
        message = _dict(messages[position])
        info = _dict(message.get("info"))
        if info.get("id") == message_id and info.get("sessionID") == session and info.get("role") == "assistant":
            rows.append((index, session, message_id, step, message))
    indices = Counter(row[0] for row in rows)
    identities = Counter((row[1], row[2]) for row in rows)
    return sorted((row for row in rows if indices[row[0]] == identities[(row[1], row[2])] == 1),
                  key=lambda row: row[0])


def _call_identity(part: dict) -> str:
    return _identity(part.get("callID")) or _identity(part.get("id"))


def _delegations(message: dict, parent: str, captured: dict, sessions: dict) -> list[dict]:
    parts = message.get("parts")
    if not isinstance(parts, list):
        return []
    tools = [part for part in parts if isinstance(part, dict) and part.get("type") == "tool"]
    call_counts = Counter(_call_identity(part) for part in tools)
    children = []
    for part in tools:
        tool = _identity(part.get("tool")).lower()
        if tool not in _SPAWN_TOOLS:
            continue
        call = _call_identity(part)
        state = _dict(part.get("state"))
        metadata = _dict(state.get("metadata"))
        title = _identity(_dict(state.get("input")).get("description"))
        targets = {_identity(metadata.get(key)) for key in ("sessionID", "sessionId")} - {""}
        child = next(iter(targets)) if len(targets) == 1 else ""
        ancestry, info = captured.get(child, (None, {}))
        if len(targets) > 1 or (call and call_counts[call] > 1):
            status = "ambiguous"
        elif not call or not child:
            status = "unconfirmed"
        elif child not in captured:
            status = "unavailable"
        elif ancestry != parent or info.get("parentID") != parent or info.get("fork") or child not in sessions:
            status = "unconfirmed"
        elif not sessions[child]["steps"]:
            status = "unavailable"
        else:
            status = "linked"
        label = _identity(info.get("title")) or title or tool
        children.append({"session": child if status == "linked" else None, "call": call,
                         "label": label[:120], "status": status})
    return children


def workflow_navigation_data(run: Trajectory) -> dict | None:
    """Return recorded call edges and stable identities for a DevEco Workflow.

    Steps remain those of their native session when a session is referenced
    more than once. A caller is a particular parent step and tool call. No
    timestamp or display name is used to assign child steps to an invocation.
    """
    raw = run.raw
    source = raw.get(NATIVE_KEY)
    messages = raw.get("messages")
    manifest = raw.get("session_manifest")
    if raw.get("_deveco_format") is not True or not is_native(source):
        return None
    if not isinstance(messages, list) or not isinstance(manifest, list):
        return None
    root = _identity(_dict(source.get("session")).get("id"))
    if not root or _dict(raw.get("info")).get("id") != root:
        return None

    captured = _capture_sessions(source)
    sessions: dict[str, dict] = {}
    for entry in manifest:
        session = _identity(_dict(_dict(entry).get("info")).get("id"))
        if session not in captured:
            continue
        parent, info = captured[session]
        if (parent or "") != entry.get("parent_session_id"):
            continue
        title = _identity(info.get("title"))
        sessions[session] = {"label": ("Main agent" if session == root else title or session)[:120],
                             "steps": [], "callers": [], "shared": False}

    rows = _workflow_rows(run.steps[:MAX_STEPS], messages, sessions)
    for index, session, *_ in rows:
        sessions[session]["steps"].append(index)
    if root not in sessions or not sessions[root]["steps"]:
        return None

    steps = {}
    for index, session, message_id, step, message in rows:
        children = _delegations(message, session, captured, sessions)
        for child in children:
            if child["session"] is not None:
                sessions[child["session"]]["callers"].append({"step": index, "call": child["call"]})
        preview = _identity(step.get("text_preview"))
        steps[index] = {
            "id": json.dumps((session, message_id), ensure_ascii=False, separators=(",", ":")),
            "session": session,
            "label": " ".join(preview.split())[:100],
            "children": children,
        }
    for frame in sessions.values():
        frame["shared"] = len(frame["callers"]) > 1
    return {"root": root, "sessions": sessions, "steps": steps}
