"""Make a bounded, redacted excerpt of a verified adjacent-request comparison."""
from __future__ import annotations

import json
import re
from difflib import SequenceMatcher
from itertools import islice

from agent_trajviz._redact import redact

MAX_CHANGED_ROWS = 18
MAX_EXCERPT_BYTES = 1200
MAX_EVIDENCE_BYTES = 16_384
_MAX_DIFF_LINES = 240
_MAX_EMBEDDED_JSON_CHARS = 64_000
_MAX_DEPTH = 24
_MAX_VALUE_MEMBERS = 512
_CHANGED = ("added", "removed", "updated", "moved")
_BASES = {"previous_verified_native_assistant_request", "recorded_request_predecessor"}
_CATEGORIES = {"system", "messages", "tools", "parameters"}
_ROLES = {"system", "developer", "user", "assistant", "tool", "function"}
_SETTINGS = {
    "frequency_penalty", "max_completion_tokens", "max_output_tokens", "max_tokens", "model",
    "parallel_tool_calls", "presence_penalty", "reasoning", "reasoning_effort",
    "response_format", "seed", "stop", "stream", "temperature", "top_k", "top_p", "tool_choice",
}

# Structural credential/identity/attachment fields may hold arbitrary short
# strings or nested objects which a credential-shaped-text matcher cannot see.
_PRIVATE_FIELDS = {
    "authorization", "authentication", "cookie", "setcookie", "tokens", "credentials", "sessionid", "requestid",
    "id", "messageid", "toolcallid", "callid", "invocationid", "userid", "traceid", "spanid",
    "sha256", "bodysha256", "filepath", "repositorypath", "workspacepath", "workdir", "cwd",
    "imageurl", "inputaudio", "imagedata", "audiodata", "filedata", "b64json",
    "reasoning", "reasoningcontent", "reasoningdetails", "thinking", "thinkingcontent",
    "encryptedcontent", "encryptedreasoning", "signature", "signaturedelta", "reasoningsignature", "thoughtsignature",
}
_CREDENTIAL_SUFFIXES = (
    "apikey", "accesskey", "privatekey", "secretkey", "secret", "secrets",
    "password", "passwd", "credential", "token",
)
_LOCAL_PATH = re.compile(
    r"(?<![\w:/])(?:/(?:Users|home|private|tmp|var|workspace|workspaces|mnt|Volumes|root)/"
    r"""|[A-Za-z]:[\\/])[^\s"'<>|,;)\]}]+"""
)
_INLINE_DATA = re.compile(r"(?i)\bdata:[^\s,;]{1,100};base64,[A-Za-z0-9+/=_-]+")
_UUID = re.compile(r"(?i)\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b")
_NATIVE_ID = re.compile(r"\b(?:ses|msg|prt|req)_[A-Za-z0-9]{12,}\b")
_EMBEDDED_ARGUMENTS = {"arguments", "functionarguments"}
_MEDIA_TYPES = {"base64", "image", "image_url", "input_image", "input_audio", "audio", "input_file", "file"}
_REASONING_TYPES = {"reasoning", "reasoning_text", "thinking", "redacted_thinking"}
_TOOLS = {
    "bash", "read", "write", "grep", "glob", "list", "task", "todowrite", "edit",
    "multiedit", "apply_patch", "experiment_read", "experiment_edit", "experiment_check",
}


def _field_name(key: str) -> str:
    return re.sub(r"[^a-z0-9]", "", key.lower())


def _private_field(key: str) -> bool:
    return key in _PRIVATE_FIELDS or key.endswith(_CREDENTIAL_SUFFIXES)


def _mask_text(value: str) -> tuple[str, bool]:
    value, redactions = redact(value)
    value, paths = _LOCAL_PATH.subn("[local path omitted]", value)
    value, media = _INLINE_DATA.subn("[attachment omitted]", value)
    value, identities = _UUID.subn("[identity omitted]", value)
    value, native_identities = _NATIVE_ID.subn("[identity omitted]", value)
    return value, bool(redactions or paths or media or identities or native_identities)


def _project(value, *, depth: int = 0, embedded_arguments: bool = False) -> tuple[object, bool]:
    if depth >= _MAX_DEPTH:
        return "[nested values omitted]", True
    if isinstance(value, dict):
        kind = value.get("type")
        kind = kind.strip().lower() if isinstance(kind, str) else None
        if value.get("thought") is True or kind in _REASONING_TYPES:
            return "[reasoning omitted]", True
        if kind in _MEDIA_TYPES:
            return "[attachment omitted]", True
        output = {}
        limited = len(value) > _MAX_VALUE_MEMBERS
        for key, field in islice(value.items(), _MAX_VALUE_MEMBERS):
            name = _field_name(key)
            if _private_field(name):
                limited = True
                continue
            _, key_masked = _mask_text(key)
            if key_masked:
                limited = True
                continue
            output[key], field_limited = _project(
                field, depth=depth + 1, embedded_arguments=name in _EMBEDDED_ARGUMENTS)
            limited |= field_limited
        return output, limited
    if isinstance(value, list):
        members = [_project(item, depth=depth + 1) for item in value[:_MAX_VALUE_MEMBERS]]
        limited = len(value) > _MAX_VALUE_MEMBERS or any(hidden for _, hidden in members)
        return [item for item, _ in members], limited
    if isinstance(value, str):
        if value.lstrip().startswith(("{", "[")):
            if len(value) > _MAX_EMBEDDED_JSON_CHARS:
                return "[oversized structured text omitted]", True
            try:
                nested = json.loads(value)
            except RecursionError:
                return "[nested structured text omitted]", True
            except ValueError:
                pass
            else:
                if isinstance(nested, (dict, list)):
                    return _project(nested, depth=depth + 1)
        if embedded_arguments:
            return "[opaque tool arguments omitted]", True
        return _mask_text(value)
    return value, False


def _text_lines(value) -> list[str]:
    if isinstance(value, str):
        return value.split("\n")
    if isinstance(value, dict) and isinstance(value.get("content"), str):
        # Keep multiline message text line-oriented. Retain other visible fields
        # for differences such as changed tool calls or block types.
        fields = {key: field for key, field in value.items() if key != "content"}
        return _text_lines(fields) + value["content"].split("\n")
    return json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2).split("\n")


def _shared_prefix(before, after, limit: int) -> int:
    return next((index for index, (old, new) in enumerate(zip(before, after)) if old != new), limit)


def _shared_edges(before, after) -> tuple[int, int]:
    prefix = _shared_prefix(before, after, min(len(before), len(after)))
    suffix = _shared_prefix(reversed(before[prefix:]), reversed(after[prefix:]),
                            min(len(before), len(after)) - prefix)
    return prefix, suffix


def _focus_line(before: str, after: str) -> tuple[str, str]:
    prefix, suffix = _shared_edges(before, after)
    start = max(0, prefix - 30)
    trim_end = max(0, suffix - 30)
    return before[start:len(before) - trim_end], after[start:len(after) - trim_end]


def _changed_lines(before: list[str], after: list[str]) -> tuple[list[str], list[str], bool]:
    prefix, suffix = _shared_edges(before, after)
    old = before[prefix:len(before) - suffix]
    new = after[prefix:len(after) - suffix]
    limited = max(len(old), len(new)) > _MAX_DIFF_LINES
    old, new = old[:_MAX_DIFF_LINES], new[:_MAX_DIFF_LINES]
    removed, added = [], []
    for kind, ai, aj, bi, bj in SequenceMatcher(a=old, b=new).get_opcodes():
        if kind == "equal":
            continue
        if kind == "replace" and aj - ai == bj - bi:
            for old_line, new_line in zip(old[ai:aj], new[bi:bj]):
                focused_old, focused_new = _focus_line(old_line, new_line)
                removed.append(focused_old)
                added.append(focused_new)
        else:
            removed.extend(old[ai:aj])
            added.extend(new[bi:bj])
    # If the changed area exceeds the analysis limit, the exact local diff
    # remains available. Report the omission even if the included lines fit.
    return removed, added, limited


def _clip(lines: list[str], limit: int) -> tuple[str, bool]:
    raw = "\n".join(lines).encode("utf-8", errors="replace")
    return raw[:limit].decode("utf-8", errors="ignore"), len(raw) > limit


def _index(component: dict) -> int | None:
    index = component.get("collection_index")
    index = component.get("position") if index is None else index
    return index if type(index) is int else None


def _excerpts(row: dict, before: dict, after: dict) -> tuple[str, str, bool]:
    status = row["status"]
    if status == "moved":
        return "", "", False
    old, old_limited = _project(before.get("content")) if before else (None, False)
    new, new_limited = _project(after.get("content")) if after else (None, False)
    old_lines = _text_lines(old) if before else []
    new_lines = _text_lines(new) if after else []
    diff_limited = False
    if status == "updated":
        old_lines, new_lines, diff_limited = _changed_lines(old_lines, new_lines)
        diff_limited |= not (old_lines or new_lines)
    limit = MAX_EXCERPT_BYTES // 2 if status == "updated" else MAX_EXCERPT_BYTES
    old_excerpt, old_clipped = _clip(old_lines, limit)
    new_excerpt, new_clipped = _clip(new_lines, limit)
    limited = old_limited or new_limited or diff_limited or old_clipped or new_clipped
    return old_excerpt, new_excerpt, limited or not (old_excerpt or new_excerpt)


def _reported_checks(component: dict) -> dict:
    value = component.get("content")
    if isinstance(value, dict):
        value = value.get("content")
    if not isinstance(value, str):
        return {}
    reported = {}
    for label, pattern in (
        ("exit_code", r"^EXIT=(\d{1,5})\s*$"),
        ("tests", r"^[#ℹ] tests (\d{1,6})\s*$"),
        ("passed", r"^[#ℹ] pass (\d{1,6})\s*$"),
        ("failed", r"^[#ℹ] fail (\d{1,6})\s*$"),
    ):
        matches = set(re.findall(pattern, value, re.MULTILINE))
        if len(matches) == 1:
            reported[label] = int(matches.pop())
    return reported


def _analysis_priority(row: dict) -> int:
    component = row.get("after") or row.get("before") or {}
    if row["status"] == "moved":
        return 4
    if component.get("role") == "user" or component.get("group") == "system":
        return 0
    if component.get("role") == "tool":
        return 1
    if component.get("role") == "assistant":
        return 3
    return 2


def _change(row: dict) -> dict:
    before, after = row.get("before") or {}, row.get("after") or {}
    component = after or before
    group = component.get("group")
    role = component.get("role")
    change = {
        "status": row["status"],
        "changes": [name for name in _CHANGED if name == row["status"] or name in row.get("changes", ())],
        "category": group if group in _CATEGORIES else "other",
        "before_index": _index(before),
        "after_index": _index(after),
    }
    if role in _ROLES:
        change["role"] = role
    if role == "tool" and row["status"] != "moved":
        for side, value in (("before", before), ("after", after)):
            if reported := _reported_checks(value):
                change[side + "_reported_checks"] = reported
    if group == "parameters":
        setting = component.get("label")
        if setting not in _SETTINGS:
            change["excerpt_limited"] = True
            return change
        change["setting"] = setting
    left, right, limited = _excerpts(row, before, after)
    if left:
        change["before_excerpt"] = left
    if right:
        change["after_excerpt"] = right
    change["excerpt_limited"] = limited
    return change


def _size(data: dict) -> int:
    return len(json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _tool_activity(step: dict) -> dict:
    """Report visible tool titles without including their inputs or outputs."""
    parts = [part for part in step.get("parts", ()) if part.get("type") == "tool_call"]
    tools = []
    for part in parts[:4]:
        name, status, title = (part.get(field) for field in ("tool_name", "status", "title"))
        tools.append({
            "tool": name if isinstance(name, str) and name in _TOOLS else "other",
            "status": status if status in ("completed", "error", "running", "pending") else "unknown",
            "recorded_title": _clip([_mask_text(title)[0]], 160)[0] if isinstance(title, str) else "",
        })
    return {"tool_calls": tools, "omitted_tool_calls": max(0, len(parts) - len(tools))}


def _analysis_focus(changes: list[dict], later_activity: dict) -> dict:
    """Highlight a compact source for the decision, separate from later activity."""
    candidates = [row for row in changes if row.get("role") in ("user", "tool", "system", "developer")
                  and row["status"] != "moved"]
    if not candidates:
        return {}
    focus = {}
    for change in candidates:
        before_checks = change.get("before_reported_checks")
        after_checks = change.get("after_reported_checks")
        excerpt = change.get("after_excerpt") or change.get("before_excerpt")
        if not (before_checks or after_checks or excerpt):
            continue
        focus = {"role": change["role"], "status": change["status"]}
        if before_checks:
            focus["before_reported_checks"] = before_checks
        if after_checks:
            focus["after_reported_checks"] = after_checks
        if excerpt:
            focus["excerpt"] = _clip([excerpt], 840)[0]
        break
    if focus:
        next_action = next((call for call in later_activity.get("tool_calls", ()) if call["recorded_title"]), None)
        if next_action:
            focus["later_recorded_action"] = next_action
    return focus


def summary_evidence(detail: dict, pair: dict, *, later_step: dict | None = None) -> dict:
    """Project exact delta rows without raw bodies or capture identifiers.

    Evidence comes from untrusted prompt text. Consumers must treat excerpts as
    data and disclose that the model receives selected, redacted excerpts.
    """
    delta = detail["component_delta"]
    if delta.get("available") is not True:
        raise ValueError("Prompt comparison unavailable")
    rows = sorted((row for row in delta["rows"] if row.get("status") in _CHANGED), key=_analysis_priority)
    data = {
        "before_step": pair["before_step"],
        "after_step": pair["after_step"],
        "basis": pair["basis"] if pair["basis"] in _BASES else "adjacent_steps",
        "counts": {status: delta["counts"][status] for status in (*_CHANGED, "unchanged")},
        "changes": [],
        "omitted_rows": len(rows),
        "excerpts_limited": True,
    }
    if later_step is not None:
        data["later_step_activity"] = _tool_activity(later_step)
    for row in rows[:MAX_CHANGED_ROWS]:
        projected = _change(row)
        data["changes"].append(projected)
        # Reserve room for final summary flags and the omitted-row count.
        if _size(data) > MAX_EVIDENCE_BYTES - 16:
            projected.pop("before_excerpt", None)
            projected.pop("after_excerpt", None)
            projected["excerpt_limited"] = True
            if _size(data) > MAX_EVIDENCE_BYTES - 16:
                data["changes"].pop()
                break
    data["omitted_rows"] -= len(data["changes"])
    data["excerpts_limited"] = bool(data["omitted_rows"] or any(row["excerpt_limited"] for row in data["changes"]))
    focus = _analysis_focus(data["changes"], data.get("later_step_activity", {}))
    if focus and _size({**data, "analysis_focus": focus}) <= MAX_EVIDENCE_BYTES:
        data["analysis_focus"] = focus
    return data
