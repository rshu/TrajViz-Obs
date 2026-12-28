"""Escaped, read-only views of captured prompt composition and verified changes."""

from __future__ import annotations

import difflib
import hashlib
import html
import json
from collections import OrderedDict

from agent_trajviz.i18n import paired_text

MAX_CONTENT_CHARACTERS = 24_000
MAX_DIFF_LINES = 240
MAX_VISIBLE_COMPONENTS = 180
MAX_TIMELINE_ITEMS = 100
_MISSING = object()

EXPLORER_CSS = """
#obs-prompt-explorer { color:var(--ov-text,#0f172a); min-width:0; font-size:14px; line-height:1.5; }
#obs-prompt-explorer * { box-sizing:border-box; }
#obs-prompt-explorer h2,#obs-prompt-explorer h3,#obs-prompt-explorer h4 { color:inherit; margin:0; line-height:1.35; }
#obs-prompt-explorer h2 { font-size:19px; }
#obs-prompt-explorer h3 { font-size:15px; }
#obs-prompt-explorer h4 { font-size:13px; }
#obs-prompt-explorer p { margin:0; }
#obs-prompt-explorer button { font:inherit; color:inherit; cursor:pointer; }
#obs-prompt-explorer button:focus-visible,#obs-prompt-explorer summary:focus-visible {
 outline:2px solid var(--ov-accent,#2563eb); outline-offset:3px; }
#obs-prompt-explorer .pe-muted { color:var(--ov-muted,#64748b); font-size:12px; }
#obs-prompt-explorer .pe-heading { display:flex; justify-content:space-between; gap:12px; align-items:flex-start; flex-wrap:wrap; }
#obs-prompt-explorer .pe-header { display:grid; gap:7px; margin-bottom:18px; }
#obs-prompt-explorer .pe-meta { display:flex; flex-wrap:wrap; gap:5px 14px; align-items:baseline; font-size:12px; color:var(--ov-muted,#64748b); }
#obs-prompt-explorer .pe-meta > span { min-width:0; max-width:100%; overflow-wrap:anywhere; }
#obs-prompt-explorer .pe-badge { display:inline-flex; align-items:center; border:1px solid var(--ov-border,#dce3ef);
 border-radius:5px; padding:2px 7px; font-size:11px; font-weight:600; line-height:1.6; overflow-wrap:anywhere; }
#obs-prompt-explorer .pe-evidence { display:flex; flex-wrap:wrap; gap:5px; align-items:center; }
#obs-prompt-explorer .pe-note { padding:10px 12px; background:var(--background-fill-secondary,#f1f5f9);
 border-left:3px solid var(--ov-accent,#2563eb); border-radius:0 5px 5px 0; font-size:12px; }
#obs-prompt-explorer .pe-note.pe-warning { border-left-color:#b7791f; }
#obs-prompt-explorer .pe-space { display:grid; gap:12px; }
#obs-prompt-explorer .pe-composition { display:grid; gap:10px; margin-bottom:18px; }
#obs-prompt-explorer .pe-stack { height:22px; display:flex; overflow:hidden; border-radius:4px;
 background:var(--background-fill-secondary,#e2e8f0); }
#obs-prompt-explorer .pe-segment { height:100%; flex-shrink:0; }
#obs-prompt-explorer .pe-legend { display:flex; flex-wrap:wrap; gap:8px 20px; font-size:12px; }
#obs-prompt-explorer .pe-legend-item { display:inline-flex; align-items:center; gap:6px; }
#obs-prompt-explorer .pe-dot { width:9px; height:9px; display:inline-block; border-radius:2px; flex-shrink:0; }
#obs-prompt-explorer .pe-total { font-weight:650; font-variant-numeric:tabular-nums; }
#obs-prompt-explorer .pe-timeline-section { display:grid; gap:9px; margin-bottom:20px; min-width:0; }
#obs-prompt-explorer .pe-timeline { display:flex; gap:6px; overflow-x:auto; padding:4px 3px 9px; max-width:100%; min-width:0; }
#obs-prompt-explorer .pe-timeline-item { display:grid; gap:5px; flex:0 0 92px; min-height:70px; align-content:start;
 text-align:left; padding:8px; background:var(--background-fill-primary,transparent); border:1px solid var(--ov-border,#dce3ef); border-radius:6px; }
#obs-prompt-explorer .pe-timeline-item.is-selected { border-color:var(--ov-accent,#2563eb); box-shadow:inset 0 0 0 1px var(--ov-accent,#2563eb); }
#obs-prompt-explorer .pe-timeline-item strong { font-size:12px; font-weight:650; }
#obs-prompt-explorer .pe-navigation { display:flex; flex-wrap:wrap; justify-content:space-between; gap:8px; align-items:center; }
#obs-prompt-explorer .pe-navigation-buttons { display:flex; flex-wrap:wrap; gap:6px; }
#obs-prompt-explorer .pe-nav-button { padding:6px 10px; min-height:34px; border:1px solid var(--ov-border,#dce3ef);
 border-radius:5px; background:var(--background-fill-primary,transparent); font-size:12px; }
#obs-prompt-explorer .pe-nav-button:disabled { cursor:default; color:var(--ov-muted,#64748b); opacity:.65; }
#obs-prompt-explorer .pe-page-status { display:grid; gap:5px; margin:0 0 14px; padding:8px 0;
 border-bottom:1px solid var(--ov-border,#dce3ef); }
#obs-prompt-explorer .pe-mini-stack { display:flex; height:12px; overflow:hidden; border-radius:2px;
 background:var(--background-fill-secondary,#e2e8f0); }
#obs-prompt-explorer .pe-timeline-size { font-size:10px; color:var(--ov-muted,#64748b); white-space:nowrap; }
#obs-prompt-explorer .pe-layout { display:grid; gap:18px; grid-template-columns:minmax(230px,.75fr) minmax(0,1.6fr); align-items:start; }
#obs-prompt-explorer .pe-components-heading { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:baseline; gap:6px; margin-bottom:8px; }
#obs-prompt-explorer .pe-components { display:grid; gap:5px; max-height:640px; overflow-y:auto; padding:3px; }
#obs-prompt-explorer .pe-component { display:grid; gap:4px; width:100%; min-width:0; padding:9px 10px;
 text-align:left; border:1px solid var(--ov-border,#dce3ef); border-radius:5px; background:var(--background-fill-primary,transparent); }
#obs-prompt-explorer .pe-component.is-selected { border-color:var(--ov-accent,#2563eb); background:color-mix(in srgb,var(--ov-accent,#2563eb) 7%,transparent); }
#obs-prompt-explorer .pe-component-name { display:flex; gap:6px; align-items:baseline; font-size:12px; font-weight:600; overflow-wrap:anywhere; }
#obs-prompt-explorer .pe-position { color:var(--ov-muted,#64748b); font-size:11px; font-weight:400; flex-shrink:0; }
#obs-prompt-explorer .pe-component-meta { display:flex; flex-wrap:wrap; gap:4px 9px; align-items:center; font-size:11px; color:var(--ov-muted,#64748b); }
#obs-prompt-explorer .pe-change { font-size:10px; font-weight:650; }
#obs-prompt-explorer .pe-added { color:var(--ov-success,#15803d); }
#obs-prompt-explorer .pe-removed { color:var(--ov-bad,#b91c1c); }
#obs-prompt-explorer .pe-modified { color:var(--ov-accent,#2563eb); }
#obs-prompt-explorer .pe-moved { color:var(--ov-warn,#92600c); }
#obs-prompt-explorer .pe-detail { min-width:0; display:grid; gap:11px; }
#obs-prompt-explorer .pe-detail-heading { display:grid; gap:5px; }
#obs-prompt-explorer .pe-detail-title { overflow-wrap:anywhere; }
#obs-prompt-explorer .pe-detail dl { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:4px 12px; margin:0; font-size:12px; }
#obs-prompt-explorer .pe-detail dt { color:var(--ov-muted,#64748b); }
#obs-prompt-explorer .pe-detail dd { margin:0; overflow-wrap:anywhere; }
#obs-prompt-explorer pre { margin:0; white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-word;
 font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; background:var(--background-fill-secondary,#f8fafc);
 color:inherit; border:1px solid var(--ov-border,#dce3ef); padding:12px; border-radius:5px; max-height:520px; overflow:auto; }
#obs-prompt-explorer details { min-width:0; }
#obs-prompt-explorer summary { cursor:pointer; font-size:12px; font-weight:600; margin-bottom:7px; }
#obs-prompt-explorer .pe-diff-line { display:block; min-height:1.6em; padding:0 5px; }
#obs-prompt-explorer .pe-diff-add { background:color-mix(in srgb,#16a34a 12%,transparent); }
#obs-prompt-explorer .pe-diff-remove { background:color-mix(in srgb,#dc2626 12%,transparent); }
#obs-prompt-explorer .pe-diff-header { color:var(--ov-muted,#64748b); }
#obs-prompt-explorer .pe-content-pair { display:grid; gap:12px; grid-template-columns:repeat(2,minmax(0,1fr)); }
#obs-prompt-explorer .pe-content-pair section { display:grid; align-content:start; gap:7px; min-width:0; }
#obs-prompt-explorer .pe-change-summary { display:flex; flex-wrap:wrap; gap:5px 14px; font-size:12px; }
#obs-prompt-explorer .pe-empty { padding:24px 0; display:grid; gap:9px; max-width:720px; }
#obs-prompt-explorer .pe-truncated { font-size:11px; color:var(--ov-muted,#64748b); margin-top:6px; }
@media (max-width:800px) {
 #obs-prompt-explorer .pe-layout { grid-template-columns:minmax(200px,.8fr) minmax(0,1.4fr); gap:12px; }
 #obs-prompt-explorer .pe-content-pair { grid-template-columns:minmax(0,1fr); }
}
@media (max-width:560px) {
 #obs-prompt-explorer .pe-layout { grid-template-columns:minmax(0,1fr); }
 #obs-prompt-explorer .pe-components { max-height:300px; }
 #obs-prompt-explorer .pe-detail dl { grid-template-columns:minmax(0,1fr); gap:2px; }
 #obs-prompt-explorer .pe-detail dd { margin-bottom:5px; }
 #obs-prompt-explorer .pe-timeline-item { flex-basis:82px; }
 #obs-prompt-explorer pre { padding:9px; }
}
"""

_KINDS = {
    "system": ("System instructions", "系统指令", "#64748b"),
    "system_section": ("System sections", "系统分段", "#64748b"),
    "tool_definition": ("Tool definitions", "工具定义", "#8b5cf6"),
    "conversation": ("Conversation", "对话消息", "#2563eb"),
    "tool_result": ("Tool results", "工具结果", "#0d9488"),
    "component_observation": ("Component observation", "组件观测", "#b7791f"),
    "opaque": ("Other captured content", "其他已捕获内容", "#94a3b8"),
}
_ADAPTERS = {"pi": "Pi", "claude-code": "Claude Code", "opencode": "OpenCode", "deveco": "DevEco Code"}
_CHANGE_LABELS = {
    "added": ("Added", "新增"),
    "removed": ("Removed", "已移除"),
    "modified": ("Changed", "已变更"),
    "moved": ("Moved", "已移动"),
    "unchanged": ("Unchanged", "未变"),
}
_EMPTY_TITLES = {
    "disabled": ("Prompt capture is off", "尚未启用提示词捕获"),
    "unavailable": ("Prompt capture is unavailable", "提示词捕获暂不可用"),
    "limit": ("Capture limit reached", "已达到捕获上限"),
}
_KNOWN_MESSAGES = {
    "Prompt capture is off. Enable local capture in the host's launch environment and reopen /obs dashboard.":
        "在宿主的启动环境中启用本地捕获，然后重新运行 /obs dashboard。",
    "Capture a new model request to inspect its composition and changes. Existing uncaptured history cannot be reconstructed here.":
        "捕获新的模型请求后即可查看其组成和变化。未捕获的历史记录无法重建。",
    "Load the host-selected session to inspect its captured prompts.":
        "加载宿主选定的会话，查看捕获的提示词。",
    "Prompt captures are available only for the host-selected session. Imported trajectories do not grant capture access.":
        "只能查看宿主选定会话的提示词，导入轨迹不会授予访问权限。",
    "No supported native prompt capture is associated with this trajectory.":
        "此轨迹没有关联的原生提示词捕获记录。",
    "This trajectory does not match the host-selected capture session.":
        "此轨迹与宿主选定的捕获会话不匹配。",
    "The host-selected source changed identity. Reopen /obs dashboard for the current session.":
        "宿主选定的来源标识已变化，请为当前会话重新打开 /obs dashboard。",
    "The session or its local captures are temporarily unavailable. Retry Refresh captures after the current write finishes.":
        "会话或其本地捕获记录暂时不可用，请等待当前写入完成后点击“刷新捕获记录”。",
}


def _i18n_attr(attr: str, en: str, zh: str) -> str:
    return (f'{attr}="{_escape(en)}" data-tv-i18n="" data-tv-i18n-attr="{attr}" '
            f'data-tv-i18n-en="{_escape(en)}" data-tv-i18n-zh="{_escape(zh)}"')


def _format_bytes_html(value: int | None) -> str:
    if value is None:
        return '<span data-tv-i18n="Size unknown">Size unknown</span>'
    return _escape(format_bytes(value))


def _escape(value) -> str:
    return html.escape(str(value), quote=True)


def _mapping(value) -> dict:
    return value if isinstance(value, dict) else {}


def _bytes(value) -> int | None:
    return value if type(value) is int and value >= 0 else None


def format_bytes(value: int | None) -> str:
    if value is None:
        return "Size unknown"
    if value < 1024:
        return f"{value:,} B"
    if value < 1024 * 1024:
        return f"{value / 1024:,.1f} KiB"
    return f"{value / (1024 * 1024):,.2f} MiB"


def component_token(identity: str) -> str:
    """Controls carry generated identifiers, never captured text or arbitrary native IDs."""
    return hashlib.sha256(identity.encode("utf-8")).hexdigest()[:24]


def _selection(record: dict) -> str:
    return str(record.get("selection_id") or record.get("record_id") or "")


def _title(component: dict) -> str:
    identity = str(component.get("id") or "Captured component")
    content = component.get("content")
    data = _mapping(content)
    name = data.get("name") or _mapping(data.get("function")).get("name")
    if component.get("kind") == "tool_definition" and isinstance(name, str):
        return name[:180]
    if identity.startswith("system:section:"):
        return identity[len("system:section:"):][:180]
    role = component.get("role")
    if role:
        label = {"toolResult": "Tool result", "tool_result": "Tool result"}.get(str(role), str(role).replace('_', ' ').capitalize())
        return f"{label} message"
    if identity.startswith("component."):
        return identity.removeprefix("component.").replace("_", " ").capitalize()
    return identity[:180]


def _rows(record: dict, mode: str) -> list[dict]:
    key = "effective_state" if mode == "effective" else "components"
    return [row for row in record.get(key, []) if isinstance(row, dict)]


def _composition(rows: list[dict], *, mini: bool = False) -> str:
    groups: OrderedDict[str, int] = OrderedDict()
    unknown = 0
    for row in rows:
        size = _bytes(row.get("utf8_bytes"))
        if size is None:
            unknown += 1
            continue
        kind = row.get("kind") if row.get("kind") in _KINDS else "opaque"
        groups[kind] = groups.get(kind, 0) + size
    total = sum(groups.values())
    segments = []
    for kind, size in groups.items():
        if not size or not total:
            continue
        label, zh_label, color = _KINDS[kind]
        segments.append(f'<span class="pe-segment" style="width:{100 * size / total:.8f}%;background:{color}" '
                        f'{_i18n_attr("title", f"{label}: {format_bytes(size)}", f"{zh_label}：{format_bytes(size)}")}></span>')
    description = "; ".join(f"{_KINDS[kind][0]}: {format_bytes(size)}" for kind, size in groups.items()) or "No measured component sizes"
    zh_description = "；".join(f"{_KINDS[kind][1]}：{format_bytes(size)}" for kind, size in groups.items()) or "无已测量的组件大小"
    bar = f'<div class="{"pe-mini-stack" if mini else "pe-stack"}" role="img" {_i18n_attr("aria-label", description, zh_description)}>{"".join(segments)}</div>'
    if mini:
        size_html = ('<span class="pe-timeline-size" data-tv-i18n="Partial size">Partial size</span>'
                     if unknown else f'<span class="pe-timeline-size">{_escape(format_bytes(total))}</span>')
        return bar + size_html
    legend = "".join(f'<span class="pe-legend-item"><span class="pe-dot" style="background:{_KINDS[kind][2]}"></span>'
                     f'{paired_text(_KINDS[kind][0], _KINDS[kind][1])} <strong>{_escape(format_bytes(size))}</strong></span>'
                     for kind, size in groups.items())
    note = (paired_text(f" · {unknown} component size{'s' if unknown != 1 else ''} unknown", f" · {unknown} 个组件大小未知")
            if unknown else "")
    return (f'<section class="pe-composition" {_i18n_attr("aria-label", "Captured composition", "已捕获的提示词组成")}>'
            f'<div class="pe-heading"><h3>{paired_text("Composition", "组成")}</h3>'
            f'<span class="pe-total">{_escape(format_bytes(total))}{note}</span></div>'
            f'{bar}<div class="pe-legend">{legend}</div>'
            f'<p class="pe-muted">{paired_text("Serialized UTF-8 bytes of captured components. These are not token counts or context-window occupancy.", "此处为已捕获组件序列化后的 UTF-8 字节数，并非 Token 数量或上下文窗口占用率。")}</p></section>')


def _content(value) -> tuple[str, bool]:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False)
    clipped = len(text) > MAX_CONTENT_CHARACTERS
    return text[:MAX_CONTENT_CHARACTERS], clipped


def _pre(value=_MISSING, *, unavailable: str = "Not present in this snapshot",
         unavailable_zh: str = "当前快照中不存在") -> str:
    if value is _MISSING:
        return f'<p class="pe-muted">{paired_text(unavailable, unavailable_zh)}</p>'
    text, clipped = _content(value)
    note = (f'<p class="pe-truncated">{paired_text("Preview limited to 24,000 characters. The captured record is unchanged.", "预览仅显示前 24,000 个字符，原始捕获记录保持不变。")}</p>'
            if clipped else "")
    return f'<pre>{_escape(text)}</pre>{note}'


def _diff(before, after) -> str:
    old, old_clipped = _content(before) if before is not _MISSING else ("", False)
    new, new_clipped = _content(after) if after is not _MISSING else ("", False)
    old_lines, new_lines = old.splitlines(), new.splitlines()
    clipped = old_clipped or new_clipped or len(old_lines) > MAX_DIFF_LINES or len(new_lines) > MAX_DIFF_LINES
    lines = difflib.unified_diff(old_lines[:MAX_DIFF_LINES], new_lines[:MAX_DIFF_LINES], fromfile="Before", tofile="After", lineterm="", n=3)
    rendered = []
    for line in lines:
        style = "pe-diff-header" if line.startswith(("---", "+++", "@@")) else "pe-diff-add" if line.startswith("+") else "pe-diff-remove" if line.startswith("-") else ""
        rendered.append(f'<span class="pe-diff-line {style}">{_escape(line) or " "}</span>')
    body = (f'<pre class="pe-diff" {_i18n_attr("aria-label", "Component changes", "组件变化")}>{"".join(rendered)}</pre>'
            if rendered else f'<p class="pe-muted">{paired_text("No text differences in this preview.", "此预览中没有文本差异。")}</p>')
    if clipped:
        body += (f'<p class="pe-truncated">{paired_text("Diff preview is limited to 240 lines and 24,000 characters per side. Compare the local records for the complete content.", "差异预览每侧仅显示前 240 行和 24,000 个字符，完整内容请直接对比本地记录。")}</p>')
    return body


def _same_lane(record: dict, selected: dict) -> bool:
    if record.get("lane_id") is not None and selected.get("lane_id") is not None:
        return record["lane_id"] == selected["lane_id"]
    keys = ("adapter", "session_id", "instance_id", "stage", "kind")
    a, b = _mapping(record.get("correlation")), _mapping(selected.get("correlation"))
    return (all(record.get(key) == selected.get(key) for key in keys)
            and a.get("agent_id") == b.get("agent_id") and a.get("branch_id") == b.get("branch_id")
            and a.get("lineage_id", a.get("run_id")) == b.get("lineage_id", b.get("run_id")))


def _baseline(records: list[dict], selected: dict) -> dict | None:
    identity = selected.get("baseline_selection_id")
    if identity:
        return next((row for row in records if _selection(row) == identity and _same_lane(row, selected)), None)
    identity = selected.get("baseline_record_id")
    candidates = [row for row in records if row.get("record_id") == identity and _same_lane(row, selected)] if identity else []
    return candidates[0] if len(candidates) == 1 else None


def _evidence(record: dict) -> tuple[tuple[str, str], tuple[str, str]]:
    stage = str(record.get("stage") or "")
    if stage == "provider.request":
        return (
            ("Provider request parameters", "提供商请求参数"),
            ("This is the captured API payload at the recorded boundary. It may be a continuation delta; earlier context can remain on the provider.",
             "这是在记录边界捕获的 API 请求体。它可能是增量续传内容，更早的上下文可能保留在提供商侧。"),
        )
    if stage.startswith("component."):
        return (
            ("Unlinked component observation", "未关联的组件观测"),
            ("This component was observed independently. Its request association is not proven, so it is not compared with another request.",
             "该组件是独立观测到的，无法证实其与特定请求的关联，因此不与其他请求进行对比。"),
        )
    if stage in {"context", "request.context"}:
        if record.get("adapter") == "claude-code":
            return (
                ("Normalized engine context", "规范化引擎上下文"),
                (
                    ("System instructions and tool declarations may be exposed separately as unlinked observations. "
                     "This view is not a reconstructed full API request."),
                    "系统指令和工具声明可能作为未关联观测单独暴露。此视图并非还原后的完整 API 请求。",
                ),
            )
        return (
            ("Engine context", "引擎上下文"),
            ("Captured before provider-specific transformations. Later handlers may change this context.",
             "在提供商特定转换之前捕获，后续处理器可能会修改此上下文。"),
        )
    if stage == "lifecycle.compaction":
        return (
            ("Compaction result", "压缩结果"),
            ("This records the native compaction event. Its internal summarizer prompt may not be exposed by the host.",
             "此记录对应原生上下文压缩事件，宿主可能不会暴露其内部摘要提示词。"),
        )
    return (
        ("Capture observation", "捕获观测"),
        ("This observation does not by itself prove a model request was dispatched.",
         "此观测本身并不足以证明已发出模型请求。"),
    )


def _page_status(dataset: dict) -> str:
    """Only explicit page summaries are rendered; opaque cursors and paths stay server-side."""
    page = _mapping(dataset.get("page"))
    if not page:
        return ""
    observations = _bytes(page.get("observations"))
    known = _bytes(page.get("known_observations"))
    oversized = _bytes(page.get("omitted_oversized")) or 0
    older, newer = page.get("has_older") is True, page.get("has_newer") is True
    parts = [f'<section class="pe-page-status" {_i18n_attr("aria-label", "Capture page status", "捕获分页状态")}>']
    if observations is not None:
        text = f"{observations:,} observation{'s' if observations != 1 else ''} loaded on this page"
        zh_text = f"当前页已加载 {observations:,} 条观测记录"
        if known is not None and known >= observations:
            text += f" · {known:,} known in this session"
            zh_text += f" · 此会话共已知 {known:,} 条"
        parts.append(f'<p class="pe-muted">{paired_text(text + ".", zh_text + "。")}</p>')
    availability_en, availability_zh = [], []
    if older:
        availability_en.append("Earlier captures available")
        availability_zh.append("存在更早的捕获记录")
    if newer:
        availability_en.append("Later captures available")
        availability_zh.append("存在更新的捕获记录")
    if availability_en:
        parts.append(f'<p class="pe-muted">{paired_text(" · ".join(availability_en) + ". Use page navigation to load them.", " · ".join(availability_zh) + "，可使用翻页按钮加载。")}</p>')
    if (older or newer) and page.get("comparison_boundary") == "visible_page_only":
        parts.append(f'<p class="pe-muted">{paired_text("Comparisons use observations on the loaded page; they do not bridge an unloaded page boundary.", "对比仅基于当前已加载页中的观测记录，不会跨越未加载的分页边界。")}</p>')
    if oversized:
        parts.append(f'<p class="pe-muted">{paired_text(f"{oversized:,} oversized observation bod" + ("y is" if oversized == 1 else "ies are") + " represented by capture-gap markers. Missing content is not an empty prompt.", f"有 {oversized:,} 条超大观测正文以捕获缺口标记代替，缺少正文不代表提示词为空。")}</p>')
    parts.append('</section>')
    return "".join(parts)


def _snapshot_badges(selected: dict, baseline: dict | None) -> str:
    stage = str(selected.get("stage") or "")
    provenance = _mapping(selected.get("provenance"))
    badges: list[tuple[str, str, str, str]] = []
    if provenance.get("point") == "claude_native_request_log":
        badges.append(("Native API log", "原生 API 日志",
                       "Request parameters from the host's local log. This is not a reconstruction of server-held context.",
                       "来自宿主本地日志的请求参数，并非服务端上下文的还原。"))
    elif stage in {"context", "request.context", "provider.request"}:
        badges.append(("Host observation", "宿主观测",
                       "Captured at the named host boundary; later handlers or provider processing may differ.",
                       "在指定的宿主边界捕获，后续处理器或提供商侧处理可能有所不同。"))
    elif stage.startswith("component."):
        badges.append(("Observed separately", "独立观测",
                       "No request association is proven for this component observation.",
                       "无法证实该组件观测与具体请求的关联。"))
    if selected.get("remote_context"):
        badges.append(("Continuation payload", "增量续传载荷",
                       "Earlier context can remain on the provider and is not reconstructed here.",
                       "更早的上下文可能保留在提供商侧，此处未予还原。"))
    if selected.get("omitted_reason"):
        reason = selected["omitted_reason"]
        label, zh_label = (
            ("Body not loaded", "正文未加载") if reason == "record_exceeds_page_budget"
            else ("No prompt components exposed", "未暴露提示词组件") if reason == "no_prompt_components_exposed"
            else ("Partial capture", "部分捕获")
        )
        badges.append((label, zh_label,
                       "The loaded evidence does not expose a complete prompt at this boundary.",
                       "已加载的证据在该边界未暴露完整的提示词。"))
    elif selected.get("comparison_status") == "capture_gap":
        badges.append(("Capture gap", "捕获缺口",
                       "The writer reported lost observations. Their request association is unknown; differences across that loss are not inferred.",
                       "写入器报告存在丢失的观测记录，无法确定其所属请求，因此不跨缺口推断差异。"))
    elif selected.get("comparison_status") == "page_boundary":
        badges.append(("Page boundary", "分页边界",
                       "An earlier comparable observation may be on another page; no comparison is inferred across that boundary.",
                       "更早的可对比观测可能位于其他页，不跨分页边界推断差异。"))
    elif baseline is not None:
        native = selected.get("baseline_relation") == "native_previous_message"
        badges.append((
            "Native predecessor" if native else "Comparable baseline",
            "原生前序消息" if native else "可对比基线",
            "Linked by the native previous-message reference." if native else "An earlier observation in the same recorded lane.",
            "通过原生前序消息引用关联。" if native else "同一记录通道中更早的一条观测记录。",
        ))
    else:
        badges.append(("No comparable baseline", "无可对比基线",
                       "No verified predecessor is available in the loaded evidence.",
                       "已加载的证据中没有可验证的前序记录。"))
    boundary = provenance.get("hook") or provenance.get("point")
    extra_badge = ""
    if isinstance(boundary, str) and boundary and boundary != "claude_native_request_log":
        extra_badge = (f'<span class="pe-badge" {_i18n_attr("title", "Recorded host hook or capture point.", "已记录的宿主钩子或捕获位置。")}>'
                       f'{paired_text("Boundary", "边界")}: {_escape(boundary[:100])}</span>')
    return (f'<div class="pe-evidence" {_i18n_attr("aria-label", "Capture evidence", "捕获证据")}>'
            + "".join(
                f'<span class="pe-badge" {_i18n_attr("title", explanation, zh_explanation)}>{paired_text(label, zh_label)}</span>'
                for label, zh_label, explanation, zh_explanation in badges
            ) + extra_badge + '</div>')


def _component_badge(component: dict, selected: dict, mode: str) -> str:
    if mode == "effective":
        label, zh_label = "Replayed native state", "回放的原生状态"
        reason, zh_reason = (
            "Derived from the recorded Pi section and tool patches. Current files are not reread.",
            "根据已记录的 Pi 分段和工具补丁推演得到，不会重新读取当前文件。",
        )
    elif str(selected.get("stage") or "").startswith("component."):
        label, zh_label = "Separate observation", "独立观测"
        reason, zh_reason = (
            "The host exposed this component without a proven request association.",
            "宿主暴露了该组件，但未证实其与具体请求的关联。",
        )
    else:
        label, zh_label = "Captured component", "已捕获组件"
        reason, zh_reason = (
            "This content is retained in the selected observation at its recorded boundary.",
            "此内容保留在所选观测记录对应的捕获边界中。",
        )
    source_en, source_zh = (("Source metadata recorded", "已记录来源元数据")
                            if component.get("source") else ("Source not attributed", "未标注来源"))
    return (f'<div class="pe-evidence" {_i18n_attr("aria-label", "Component evidence", "组件证据")}>'
            f'<span class="pe-badge" {_i18n_attr("title", reason, zh_reason)}>{paired_text(label, zh_label)}</span>'
            f'<span class="pe-badge">{paired_text(source_en, source_zh)}</span>'
            f'<span class="pe-badge">{paired_text("Tokens unmeasured", "未测量 Token")}</span></div>')


def _timeline(records: list[dict], selected: dict, mode: str) -> str:
    lane = [record for record in records if _same_lane(record, selected)
            and (_rows(record, mode) or record.get("omitted_reason"))]
    if not lane:
        return ""
    index = next((index for index, row in enumerate(lane) if _selection(row) == _selection(selected)), 0)
    start = max(0, min(index - MAX_TIMELINE_ITEMS // 2, len(lane) - MAX_TIMELINE_ITEMS))
    visible = lane[start:start + MAX_TIMELINE_ITEMS]
    buttons = []
    for offset, row in enumerate(visible, start + 1):
        current = _selection(row) == _selection(selected)
        observed_at = row.get("observed_at")
        title = f"Select snapshot {offset}, {observed_at or 'time unknown'}"
        summary = ('<span class="pe-timeline-size pe-warning" data-tv-i18n="Capture incomplete">Capture incomplete</span>'
                   if row.get("omitted_reason") else _composition(_rows(row, mode), mini=True))
        buttons.append(f'<button type="button" class="pe-timeline-item{" is-selected" if current else ""}" '
                       f'data-obs-prompt-request="{_escape(_selection(row))}" aria-label="{_escape(title)}" '
                       f'aria-current="{"step" if current else "false"}"><strong>{paired_text(f"Snapshot {offset}", f"快照 {offset}")}</strong>'
                       f'{summary}</button>')
    if len(visible) < len(lane):
        note = paired_text(f"Showing {start + 1}–{start + len(visible)} of {len(lane)} snapshots.",
                           f"当前显示第 {start + 1}–{start + len(visible)} 个，共 {len(lane)} 个快照。")
    else:
        note = paired_text(f"{len(lane)} snapshots in this lane.", f"此通道共有 {len(lane)} 个快照。")
    navigation = []
    for direction, label, zh_label, neighbor in (
        ("previous", "Previous snapshot", "上一个快照", lane[index - 1] if index > 0 else None),
        ("next", "Next snapshot", "下一个快照", lane[index + 1] if index + 1 < len(lane) else None),
    ):
        attribute = f'data-obs-prompt-request="{_escape(_selection(neighbor))}"' if neighbor else 'disabled aria-disabled="true"'
        navigation.append(f'<button type="button" class="pe-nav-button" data-obs-prompt-navigation="{direction}" {attribute}>'
                          f'{paired_text(label, zh_label)}</button>')
    return (f'<section class="pe-timeline-section" {_i18n_attr("aria-label", "Prompt evolution", "提示词演变")}>'
            f'<div class="pe-heading"><h3>{paired_text("Evolution in this lane", "当前通道中的变化")}</h3>'
            f'<span class="pe-muted">{note}</span></div><div class="pe-timeline">{"".join(buttons)}</div>'
            f'<div class="pe-navigation"><span class="pe-muted">'
            f'{paired_text(f"Snapshot {index + 1} of {len(lane)} loaded in this lane", f"此通道已加载第 {index + 1}/{len(lane)} 个快照")}'
            f'</span><div class="pe-navigation-buttons">{"".join(navigation)}</div></div></section>')


def render_explorer(dataset: dict, selected_request: str | None = None, selected_component: str | None = None, *,
                    mode: str = "physical", changes_only: bool = False) -> str:
    """Render one selected capture. All interactions are selection-only data attributes."""
    records = [row for row in dataset.get("records", []) if isinstance(row, dict)]
    root = '<div id="obs-prompt-explorer">'
    if _mapping(dataset.get("source_health")).get("status") == "stale":
        root += ('<div class="pe-note pe-warning" role="status">'
                 + paired_text(
                     'Live DevEco session refresh failed. The last successful native session is being used; '
                     'child-session discovery may be stale. Retry the obs tool with command "overview" or "dashboard". '
                     'Available prompt observations remain readable below.',
                     'DevEco 实时会话刷新失败。当前仍在使用上一次成功的原生会话，子会话发现结果可能已过期。'
                     '请使用 "overview" 或 "dashboard" 命令重试 obs 工具，下方仍可查看已有提示词观测。',
                 ) + '</div>')
    if dataset.get("history_reset") is True:
        root += ('<p class="pe-note pe-warning">'
                 + paired_text("Session history changed or the saved window expired. Showing newest captures.",
                               "会话历史已变化或已保存的窗口已过期，当前显示最新捕获记录。")
                 + '</p>')
    if not records:
        status = dataset.get("status", "empty")
        title_en, title_zh = _EMPTY_TITLES.get(status, ("No prompt snapshots yet", "暂无提示词快照"))
        message = dataset.get("message") or "Capture a new model request to inspect its composition and changes. Existing uncaptured history cannot be reconstructed here."
        message_html = paired_text(message, _KNOWN_MESSAGES[message]) if message in _KNOWN_MESSAGES else _escape(message)
        return (root + _page_status(dataset)
                + f'<div class="pe-empty"><h2>{paired_text(title_en, title_zh)}</h2><p>{message_html}</p>'
                + f'<p class="pe-muted">{paired_text("Read-only · Local capture · Separate from usage telemetry", "只读 · 本地捕获 · 与使用情况遥测分开保存")}</p></div></div>')
    selected = next((row for row in records if _selection(row) == selected_request), None)
    if selected is None:
        selected = next((row for row in reversed(records) if _rows(row, "physical")), records[-1])
    if mode != "effective" or "effective_state" not in selected:
        mode = "physical"
    rows = _rows(selected, mode)
    baseline = _baseline(records, selected)
    old_rows = _rows(baseline, mode) if baseline is not None else []
    changes = _mapping(selected.get("effective_state_changes" if mode == "effective" else "changes"))
    comparable = baseline is not None and selected.get("comparison_status") not in {"unlinked_component", "capture_incomplete", "capture_gap", "page_boundary"}
    old_by_id = {str(row.get("id")): row for row in old_rows}
    current_by_id = {str(row.get("id")): row for row in rows}
    removed = [old_by_id[str(identity)] for identity in changes.get("removed", []) if str(identity) in old_by_id] if comparable else []
    selectable = [*rows, *removed]
    changed_ids = [*changes.get("modified", []), *changes.get("added", []), *changes.get("removed", []), *changes.get("moved", [])] if comparable else []
    if changes_only and comparable:
        selectable = [row for row in selectable if row.get("id") in changed_ids]
    chosen = next((row for row in selectable if selected_component in {str(row.get("id")), component_token(str(row.get("id")))}), None)
    if chosen is None:
        chosen = next((row for identity in changed_ids for row in selectable if row.get("id") == identity), selectable[0] if selectable else None)
    (boundary_en, boundary_zh), (explanation_en, explanation_zh) = _evidence(selected)
    raw_adapter = selected.get("adapter")
    adapter_html = (_escape(_ADAPTERS[raw_adapter]) if raw_adapter in _ADAPTERS
                    else _escape(str(raw_adapter)) if raw_adapter else paired_text("Unknown agent", "未知智能体"))
    correlation = _mapping(selected.get("correlation"))
    agent = correlation.get("agent_id")
    scope_html = (paired_text("Main agent", "主智能体") if agent is None and correlation.get("scope") == "main"
                  else _escape(str(agent)) if agent else paired_text("Agent scope not recorded", "未记录智能体范围"))
    model = _mapping(selected.get("model"))
    raw_model = model.get("id") or model.get("modelID")
    model_html = _escape(str(raw_model)) if raw_model else paired_text("Model not recorded", "未记录模型")
    observed_at = selected.get("observed_at")
    time_html = _escape(str(observed_at)) if observed_at else paired_text("Time not recorded", "未记录时间")
    parts = [root,
             (f'<header class="pe-header"><div class="pe-heading"><h2>{paired_text("Captured composition", "已捕获的提示词组成")}</h2>'
              f'<span class="pe-badge">{paired_text(boundary_en, boundary_zh)}</span></div>'),
             f'<div class="pe-meta"><span>{adapter_html}</span><span>{scope_html}</span><span>{model_html}</span><span>{time_html}</span></div>',
             f'<p class="pe-muted">{paired_text(explanation_en, explanation_zh)}</p>{_snapshot_badges(selected, baseline if comparable else None)}</header>',
             _page_status(dataset)]
    if selected.get("remote_context"):
        parts.append('<div class="pe-note pe-warning">'
                     + paired_text("Earlier context is retained by the provider and is not reconstructed in this payload view. Missing fields here do not mean that context was removed.",
                                   "更早的上下文由提供商保留，未在此载荷视图中还原。此处缺少的字段并不表示对应上下文已被移除。")
                     + '</div>')
    if mode == "effective":
        parts.append('<div class="pe-note">'
                     + paired_text("Active Pi system sections and tool declarations after applying the recorded patches. Conversation messages remain in the captured-structure view.",
                                   "此视图展示应用已记录补丁后的 Pi 当前系统分段和工具声明。对话消息仍位于“请求组件”视图中。")
                     + '</div>')
    elif selected.get("adapter") == "pi" and "effective_state" in selected:
        parts.append('<p class="pe-muted">'
                     + paired_text("Pi can record system and tool patches. Choose Pi active system / tools above to inspect the retained instructions and tool declarations.",
                                   "Pi 会记录系统指令和工具补丁。在上方切换为“Pi 当前系统提示词与工具”即可查看保留后的指令与工具声明。")
                     + '</p>')
    omitted = selected.get("omitted_reason")
    if omitted:
        if omitted == "record_exceeds_page_budget":
            omitted_html = paired_text(
                "The observation body exceeds this page's preview budget and was not loaded. Use the local JSON inspector to inspect the retained capture.",
                "该观测正文超出了当前页的预览预算，因此未加载。请使用本地 JSON 查看器检查完整捕获记录。",
            )
        elif omitted == "no_prompt_components_exposed":
            omitted_html = paired_text(
                "No prompt components were exposed by this observation. It may be a control frame; it does not establish an empty prompt or a context removal.",
                "此观测未暴露任何提示词组件，可能是控制帧，不能据此认定提示词为空或上下文已被移除。",
            )
        else:
            omitted_html = paired_text(
                "This capture is incomplete. Component removals and an empty prompt cannot be inferred from it.",
                "此捕获记录不完整，无法据此推断组件被移除或提示词为空。",
            )
        parts.append(f'<div class="pe-note pe-warning">{omitted_html}</div>')
    # The loader has already restricted this dataset to authorized sessions.
    # A plugin writer can span several of those sessions, while its loss
    # counters do not identify which request (or session) was affected.
    notices = [gap for gap in dataset.get("capture_gaps", []) if isinstance(gap, dict)
               and gap.get("adapter") == selected.get("adapter")]
    gaps = [gap for gap in notices if gap.get("reason") != "writer_loss"
            and gap.get("session_id") == selected.get("session_id")]
    if gaps:
        parts.append('<div class="pe-note pe-warning">'
                     + paired_text(
                         f"{len(gaps)} capture gap or health observation{'s' if len(gaps) != 1 else ''} recorded for this session. Some intermediate evidence may be unavailable.",
                         f"此会话记录了 {len(gaps)} 条捕获缺口或健康状况提示，部分中间证据可能不可用。",
                     ) + '</div>')
    if selected.get("instance_id") and any(gap.get("reason") == "writer_loss" and gap.get("scope") == "writer"
            and gap.get("attribution") == "request_unknown" and gap.get("instance_id") == selected["instance_id"] for gap in notices):
        parts.append('<div class="pe-note pe-warning">'
                     + paired_text(
                         "The capture writer reported dropped or failed observations. Which requests were affected is unknown; this warning can apply beyond the selected lane.",
                         "捕获写入器报告存在丢弃或失败的观测记录，无法确定受影响的请求，此警告也可能影响所选通道之外的记录。",
                     ) + '</div>')
    parts.append(_timeline(records, selected, mode))
    parts.append(_composition(rows) if rows else '<p class="pe-note">'
                 + paired_text("No prompt components were exposed at this boundary.", "在此捕获边界未暴露任何提示词组件。") + '</p>')
    if comparable:
        labels = "".join(
            f'<span class="pe-{kind}">{paired_text(f"{len(changes.get(kind, []))} {_CHANGE_LABELS[kind][0].lower()}", f"{_CHANGE_LABELS[kind][1]} {len(changes.get(kind, []))} 项")}</span>'
            for kind in ("added", "modified", "removed", "moved", "unchanged")
        )
        parts.append(f'<div class="pe-change-summary" {_i18n_attr("aria-label", "Changes from verified baseline", "与已验证基线的差异")}>{labels}</div>')
        parts.append('<p class="pe-muted">'
                     + paired_text("Moved counts position shifts separately; it can overlap changed or unchanged content counts.",
                                   "“已移动”单独统计位置变化，可能与“已变更”或“未变”的数量重叠。")
                     + '</p>')
    else:
        reason_en, reason_zh = (
            ("This is an unlinked observation; no request-to-request comparison is inferred.",
             "这是一条未关联的观测记录，不推断请求间的变化。")
            if selected.get("comparison_status") == "unlinked_component"
            else ("The baseline is outside this loaded page; no comparison is inferred across the page boundary.",
                  "基线位于当前已加载页之外，不跨分页边界推断变化。")
            if selected.get("comparison_status") == "page_boundary"
            else ("No comparable baseline is available for this snapshot.",
                  "此快照没有可对比的基线。")
        )
        parts.append(f'<p class="pe-muted">{paired_text(reason_en, reason_zh)}</p>')
        if changes_only:
            parts.append('<p class="pe-muted">'
                         + paired_text("A changed-components filter needs a comparable baseline. Available captured components remain visible.",
                                       "筛选有变化的组件需要可对比的基线，下方仍显示全部已捕获组件。")
                         + '</p>')
    if not selectable:
        if changes_only and comparable:
            parts.append('<p class="pe-note">'
                         + paired_text("No changed components in this snapshot. Captured content and component positions match the baseline.",
                                       "此快照没有发生变化的组件，已捕获的内容和组件位置均与基线一致。")
                         + '</p>')
        return "".join(parts) + '</div>'
    selected_index = next((index for index, row in enumerate(selectable) if row is chosen), 0)
    start = max(0, min(selected_index - MAX_VISIBLE_COMPONENTS // 2, len(selectable) - MAX_VISIBLE_COMPONENTS))
    buttons = []
    for row in selectable[start:start + MAX_VISIBLE_COMPONENTS]:
        identity = str(row.get("id"))
        statuses = [kind for kind in ("added", "modified", "removed", "moved") if comparable and identity in changes.get(kind, [])]
        if comparable and identity in changes.get("unchanged", []):
            statuses.append("unchanged")
        badges = "".join(
            f'<span class="pe-change pe-{kind}" data-tv-i18n="{"Content same" if kind == "unchanged" else _CHANGE_LABELS[kind][0]}">'
            f'{"Content same" if kind == "unchanged" else _CHANGE_LABELS[kind][0]}</span>'
            for kind in statuses
        )
        position_html = ('<span class="pe-position" data-tv-i18n="Removed">Removed</span>'
                         if identity not in current_by_id
                         else f'<span class="pe-position">{_escape(str(int(row.get("position", 0)) + 1))}</span>')
        buttons.append(f'<button type="button" class="pe-component{" is-selected" if row is chosen else ""}" '
                       f'data-obs-prompt-component="{component_token(identity)}" aria-pressed="{str(row is chosen).lower()}">'
                       f'<span class="pe-component-name">{position_html}{_escape(_title(row))}</span>'
                       f'<span class="pe-component-meta"><span>{_format_bytes_html(_bytes(row.get("utf8_bytes")))}</span>{badges}</span></button>')
    list_en = f"{len(selectable)} changed · {len(rows)} captured" if changes_only and comparable else f"{len(rows)} captured"
    list_zh = f"{len(selectable)} 项有变化 · 共捕获 {len(rows)} 项" if changes_only and comparable else f"共捕获 {len(rows)} 项"
    if len(selectable) > len(buttons):
        list_en += f" · showing {start + 1}–{start + len(buttons)}"
        list_zh += f" · 显示第 {start + 1}–{start + len(buttons)} 项"
    list_heading = paired_text("Changed components", "有变化的组件") if changes_only and comparable else paired_text("Components", "组件")
    parts.append(f'<div class="pe-layout"><section {_i18n_attr("aria-label", "Ordered components", "组件列表")}>'
                 f'<div class="pe-components-heading"><h3>{list_heading}</h3>'
                 f'<span class="pe-muted">{paired_text(list_en, list_zh)}</span></div>'
                 f'<div class="pe-components">{"".join(buttons)}</div></section>')
    identity = str(chosen.get("id"))
    old, current = old_by_id.get(identity), current_by_id.get(identity)
    kind_en, kind_zh, _ = _KINDS.get(chosen.get("kind"), _KINDS["opaque"])
    parts.append(f'<section class="pe-detail" {_i18n_attr("aria-label", "Selected component", "所选组件")}>'
                 f'<div class="pe-detail-heading"><h3 class="pe-detail-title">{_escape(_title(chosen))}</h3>'
                 f'<p class="pe-muted">{paired_text(kind_en, kind_zh)} · {_format_bytes_html(_bytes(chosen.get("utf8_bytes")))}</p></div>')
    parts.append(_component_badge(chosen, selected, mode))
    source = chosen.get("source")
    if source is None:
        source_html = paired_text("Source not attributed", "未标注来源")
    else:
        source_text = json.dumps(source, ensure_ascii=False) if isinstance(source, (dict, list)) else str(source)
        source_html = _escape(source_text[:1500]) + (paired_text("… (source preview limited)", "…（来源预览已截断）")
                                                     if len(source_text) > 1500 else "")
    parts.append(f'<dl><dt>{paired_text("Identity", "标识")}</dt><dd>{_escape(identity)}</dd>'
                 f'<dt>{paired_text("Source", "来源")}</dt><dd>{source_html}</dd>'
                 f'<dt>{paired_text("Tokens", "Token 数")}</dt><dd>{paired_text("Not measured per component", "未按组件单独测量")}</dd></dl>')
    changed = comparable and identity in [*changes.get("added", []), *changes.get("modified", []), *changes.get("removed", [])]
    if changed:
        parts.append(f'<details open><summary>{paired_text("Changes from baseline", "与基线的差异")}</summary>'
                     + _diff(old.get("content", _MISSING) if old else _MISSING, current.get("content", _MISSING) if current else _MISSING)
                     + '</details>')
        parts.append(f'<details><summary>{paired_text("Before and after content", "变化前后的内容")}</summary>'
                     f'<div class="pe-content-pair"><section><h4>{paired_text("Before", "变化前")}</h4>'
                     + _pre(old.get("content", _MISSING) if old else _MISSING) + f'</section><section><h4>{paired_text("After", "变化后")}</h4>'
                     + _pre(current.get("content", _MISSING) if current else _MISSING) + '</section></div></details>')
    else:
        if comparable:
            parts.append(f'<p class="pe-muted">{paired_text("Content unchanged from the verified baseline.", "内容与已验证的基线一致。")}</p>')
            if identity in changes.get("moved", []) and old is not None and current is not None:
                old_position, new_position = _bytes(old.get("position")), _bytes(current.get("position"))
                if old_position is not None and new_position is not None:
                    parts.append('<p class="pe-muted">'
                                 + paired_text(
                                     f"Position shifted from {old_position + 1} to {new_position + 1}; the captured content is the same.",
                                     f"位置从第 {old_position + 1} 位移动到第 {new_position + 1} 位，已捕获内容未变。",
                                 ) + '</p>')
        parts.append(_pre(chosen.get("content", _MISSING),
                          unavailable="Content was not retained in this capture",
                          unavailable_zh="此次捕获未保留该内容"))
    parts.append('</section></div></div>')
    return "".join(parts)
