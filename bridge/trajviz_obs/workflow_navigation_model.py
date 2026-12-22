"""Compact navigation data for the DevEco steps already loaded in Workflow."""

from __future__ import annotations

import json
import re
from collections import Counter
from typing import Any

from agent_trajviz import Trajectory
from agent_trajviz.insight.session import MAX_STEPS

from .deveco import _SPAWN_TOOLS, NATIVE_KEY, _child_parent_matches, _dict, _spawn_targets, is_native
from .workflow_repair import attach_repair
from .workflow_verification import attach_verification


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
    """Match Workflow user and assistant cards to their recorded native owners."""
    rows = []
    for step in steps:
        session = _identity(step.get("session_id"))
        message_id = _identity(step.get("id")) or _identity(step.get("message_id"))
        role = step.get("role")
        index, position = step.get("index"), step.get("raw_index")
        if (
            role not in {"assistant", "user"} or session not in sessions or not message_id
            or type(index) is not int or index < 0 or type(position) is not int or not 0 <= position < len(messages)
        ):
            continue
        message = _dict(messages[position])
        info = _dict(message.get("info"))
        if info.get("id") == message_id and info.get("sessionID") == session and info.get("role") == role:
            rows.append((index, session, message_id, step, message))
    indices = Counter(row[0] for row in rows)
    identities = Counter((row[1], row[2]) for row in rows)
    return sorted((row for row in rows if indices[row[0]] == identities[(row[1], row[2])] == 1),
                  key=lambda row: row[0])


def _call_identity(part: dict) -> str:
    return _identity(part.get("callID")) or _identity(part.get("id"))


def _assistant_label(step: dict) -> str:
    """Use assistant text only. Workflow's text_preview can contain a tool title or reasoning."""
    for part in step.get("parts", []):
        if part.get("type") == "text" and not part.get("synthetic"):
            text = _identity(part.get("text")).strip()
            if text:
                label = " ".join(text.split())
                if len(label) <= 100:
                    return label
                # Keep the preview compact without presenting a fragment as a complete message.
                split = label.rfind(" ", 75, 100)
                return label[:split if split >= 0 else 99].rstrip() + "…"
    return ""


def _tool_preview(part: dict) -> dict[str, str]:
    """Include only a short tool identifier and a known execution state."""
    name = _identity(part.get("tool_name"))
    status = _identity(part.get("status"))
    return {
        "name": name if re.fullmatch(r"\w[\w.-]{0,63}", name) else "tool",
        "status": status if status in {"completed", "error", "running", "pending"} else "unknown",
    }


def _visible_tool_positions(step: dict) -> tuple[list[dict], dict[tuple[str, str], int | None]]:
    """Index exact tool IDs and part IDs in the order Workflow renders them."""
    tools = [part for part in step.get("parts", []) if part.get("type") == "tool_call"]
    positions: dict[tuple[str, str], int | None] = {}
    for position, part in enumerate(tools):
        for field in ("part_id", "tool_id"):
            value = _identity(part.get(field))
            if value:
                key = (field, value)
                positions[key] = position if key not in positions else None
    return tools, positions


def _confirmed_parent(captured: dict, child: str, parent: str) -> bool:
    ancestry, info = captured.get(child, (None, {}))
    return ancestry == parent and _child_parent_matches(info, parent)


def _delegations(message: dict, parent: str, captured: dict, sessions: dict,
                 positions: dict[tuple[str, str], int | None]) -> tuple[list[dict], set[str]]:
    parts = message.get("parts")
    if not isinstance(parts, list):
        return [], set()
    tools = [part for part in parts if isinstance(part, dict) and part.get("type") in {"tool", "tool_call"}]
    call_counts = Counter(_call_identity(part) for part in tools)
    part_counts = Counter(_identity(part.get("id")) for part in tools)
    children = []
    uncertain = set()
    for part in tools:
        tool = _identity(part.get("tool")).lower()
        if part.get("type") != "tool" or tool not in _SPAWN_TOOLS:
            continue
        call = _call_identity(part)
        state = _dict(part.get("state"))
        metadata = _dict(state.get("metadata"))
        targets, conflicting = _spawn_targets(metadata)
        child = next(iter(targets)) if targets and not conflicting else ""
        if conflicting or (call and call_counts[call] > 1):
            status = "ambiguous"
        elif not call or not child:
            status = "unconfirmed"
        elif child not in captured:
            status = "unavailable"
        elif not _confirmed_parent(captured, child, parent) or child not in sessions:
            status = "unconfirmed"
        else:
            status = "linked"
        if status in {"ambiguous", "unconfirmed"}:
            uncertain.update(
                target for target in targets if target in sessions and _confirmed_parent(captured, target, parent)
            )
        part_id = _identity(part.get("id"))
        tool_ordinal = None
        if status == "linked":
            if part_id and part_counts[part_id] == 1:
                tool_ordinal = positions.get(("part_id", part_id))
            elif not part_id:
                tool_ordinal = positions.get(("tool_id", call))
        _, info = captured.get(child, (None, {}))
        label = _identity(info.get("title")) or tool
        children.append({"session": child if status == "linked" else None, "call": call,
                         "label": label[:120], "status": status, "tool_ordinal": tool_ordinal})
    return children, uncertain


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
        sessions[session] = {"parent": parent if parent and _confirmed_parent(captured, session, parent) else None,
                             "label": ("Main agent" if session == root else title or session)[:120],
                             "steps": [], "users": [], "callers": [], "shared": False, "uncertain_caller": False}

    rows = _workflow_rows(run.steps[:MAX_STEPS], messages, sessions)
    users = {}
    steps = {}
    if root not in sessions:
        return None
    for index, session, message_id, step, message in rows:
        identity = json.dumps((session, message_id), ensure_ascii=False, separators=(",", ":"))
        if step["role"] == "user":
            users[index] = {"id": identity, "session": session}
            sessions[session]["users"].append(index)
            continue
        sessions[session]["steps"].append(index)
        tools, positions = _visible_tool_positions(step)
        children, uncertain = _delegations(message, session, captured, sessions, positions)
        for child_session in uncertain:
            sessions[child_session]["uncertain_caller"] = True
        for child in children:
            if child["session"] is not None:
                sessions[child["session"]]["callers"].append({"step": index, "call": child["call"]})
        steps[index] = {
            "id": identity,
            "session": session,
            "label": _assistant_label(step),
            "children": children,
            "tool_count": len(tools),
            "tools": [_tool_preview(tool) for tool in tools[:3]],
        }
    attach_verification(rows, steps, source.get("directory"))
    if len(captured) == 1:
        attach_repair(rows, steps, messages)
    outside_view = Counter(
        _identity(step.get("session_id")) for step in run.steps[MAX_STEPS:]
        if step.get("role") in {"user", "assistant"}
    )
    for session, frame in sessions.items():
        frame["shared"] = len(frame["callers"]) > 1
        frame["steps_beyond_limit"] = outside_view[session]
    return {"root": root, "sessions": sessions, "steps": steps, "user_steps": users}
