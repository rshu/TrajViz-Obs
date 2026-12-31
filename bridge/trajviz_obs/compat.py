"""Version-checked compatibility shims for TrajViz internals.

The plugin ships against the published ``agent-trajviz>=0.7.1,<0.8``. These integrations need internal seams:

1. **The real context window everywhere.** ``context_pressure(window_limit=)`` and the ``context_*`` views take
   an override, but the issues, the brief and the export do not. :func:`load_run` writes the window
   into ``run.raw["metadata"]["context_window_limit"]`` before anything is computed, so every consumer measures
   against it (TrajViz then calls it ``declared``; :func:`window_info` reports ``override``).
2. **Session-mode labeling.** ``label_trajectory()`` has no ``chat=``; :func:`labeler_chat` patches the
   labeler's ``call_llm`` (and its retry sleep) for the duration of a capture or replay.
3. **A step cap on env-mode labeling.** ``label_trajectory()`` labels every step; :func:`labeler_step_cap`
   wraps its real ``call_llm`` so only the first steps reach the endpoint, as session mode labels them.
4. **Attribution evidence.** :func:`install_attribution_guard` retains the bundled engine's native-source
   certification and refuses non-finite capability evidence before it reaches JSON or the dashboard.
5. **Local command display records.** Native conversion skips known command UI text, retaining source
   positions and tool results so inspecting a session does not become part of its work trajectory.
6. **OpenCode 2 records.** The versioned capture adapter normalizes the native message schema and
   retains explicit skill, timing and compaction observations without changing the original source.

It also runs TrajViz's plugins (public API): ``load()`` reads only the formats already registered, so
:func:`load_plugins` runs ``agent_trajviz.load_plugins()`` once per process before the first load or view lookup,
as TrajViz's own command does on start.
"""

from __future__ import annotations

import contextlib
import copy
import functools
import inspect
import json
import math
import re
import sys
import types
import weakref
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Iterator
from contextvars import ContextVar
from dataclasses import replace
from pathlib import Path
from typing import Any

import agent_trajviz
from agent_trajviz import LoadError, Trajectory

from bootstrap import REQUIRED, supported_version

from .errors import BridgeError
from .native_quality import _clone_native_function, project_analysis, project_brief, project_view  # noqa: F401
from .native_records import claude_usage_gaps, normalize_native_records

#: The installed TrajViz version.
TRAJVIZ_VERSION: str = agent_trajviz.__version__

#: ``LoadError`` codes that mean "no assistant step yet" for the session being written.
_EMPTY_CODES = frozenset({"unknown_format", "no_steps"})

#: Runs whose window :func:`load_run` set, with that window.
_OVERRIDES: weakref.WeakKeyDictionary[Trajectory, int] = weakref.WeakKeyDictionary()

# A reloadable export keeps its original provenance in ``run.source``. That value is content, not the
# path opened by this process, so it must never decide which input an artifact writer may replace.
_INPUT_PATHS: weakref.WeakKeyDictionary[Trajectory, Path] = weakref.WeakKeyDictionary()
_INPUT_FILES: weakref.WeakKeyDictionary[Trajectory, tuple[Path, ...]] = weakref.WeakKeyDictionary()
_CONSUMED_INPUTS: ContextVar[list[Path] | None] = ContextVar("trajviz_obs_consumed_inputs", default=None)
_TRANSCRIPT_FACTS: weakref.WeakKeyDictionary[Trajectory, Any] = weakref.WeakKeyDictionary()
_CAPTURED_FACTS: ContextVar[list[Any] | None] = ContextVar("trajviz_obs_captured_facts", default=None)
_TRUNCATED_RUNS: weakref.WeakKeyDictionary[Trajectory, dict[int, Trajectory]] = weakref.WeakKeyDictionary()


class EmptySession(BridgeError):
    """The current session has no assistant step yet, so there is nothing to analyze."""

    def __init__(self, reason: str, *, path: str | None = None) -> None:
        super().__init__("empty_session", reason, path=path)
        self.reason = reason


def check_supported() -> None:
    """Refuse a TrajViz outside ``>=0.7.1,<0.8``, whose internals the shims were not written against."""
    if not supported_version(TRAJVIZ_VERSION):
        raise BridgeError("unsupported_trajviz",
                          f"agent-trajviz {TRAJVIZ_VERSION} is installed. This bridge needs {REQUIRED}. "
                          "Reload the plugin or restart the agent server. If this persists, check trajvizSource.",
                          version=TRAJVIZ_VERSION, required=REQUIRED)


@functools.cache
def _plugin_outcome() -> tuple[tuple[str, ...], str | None]:
    """The one ``agent_trajviz.load_plugins()`` call of this process: ``(names loaded, None)`` or ``((), error)``."""
    try:
        with contextlib.redirect_stdout(sys.stderr):
            return tuple(agent_trajviz.load_plugins()), None
    except agent_trajviz.PluginError as exc:
        return (), str(exc)


def load_plugins() -> list[str]:
    """Run the installed TrajViz plugins (formats, views) once per process; the names of those loaded.

    Later calls repeat the first outcome without running any hook again. A plugin whose hook fails raises
    ``BridgeError("plugin_error")``, on this call and every later one. What a hook prints goes to stderr, so
    stdout keeps only the bridge's one JSON document.
    """
    loaded, error = _plugin_outcome()
    if error is not None:
        raise BridgeError("plugin_error", error)
    from .shell_labels import install as install_shell_labels

    install_shell_labels()
    _install_ascii_output_estimate()
    _install_linear_agent_labels()
    _install_cached_session_from_run()
    _install_native_record_filter()
    from .opencode import install as install_opencode

    install_opencode()
    from .deveco import install as install_deveco

    install_deveco()
    _install_dsh_input_tracking()
    from .pi import install as install_pi

    install_pi()
    from .archive import install as install_archive

    install_archive()
    return list(loaded)


def _install_ascii_output_estimate() -> None:
    """Avoid scanning every byte of large ASCII tool outputs for Chinese characters.

    The 0.7.1 oversized-output detector counts CJK code points in Python on
    every snapshot. ASCII strings have a known CJK count of zero. Keep the
    engine estimator for every other input and leave other consumers alone.
    """
    if TRAJVIZ_VERSION != "0.7.1":
        return
    from agent_trajviz.insight import patterns, token_explain

    native = token_explain._est_tokens
    if patterns._est_tokens is not native:
        return

    @functools.wraps(native)
    def estimate(text):
        if type(text) is str and text and text.isascii():
            return max(1, round(len(text) / token_explain.OTHER_CHARS_PER_TOKEN))
        return native(text)

    patterns._est_tokens = estimate


def _rebind_symbol(attr: str, old: Any, new: Any) -> None:
    """Update ``from ... import <attr>`` bindings in already-imported engine/bridge modules."""
    for name, module in list(sys.modules.items()):
        if (module is not None and name.startswith(("agent_trajviz", "trajviz_obs"))
                and getattr(module, attr, None) is old):
            setattr(module, attr, new)


def _batch_tagged_subagent_labels(agent_ids: Iterable[str], steps: list[dict], *,
                                  max_len: int = 20) -> dict[str, str | None]:
    """Single-pass ``O(N + A)`` equivalent of per-agent ``tagged_subagent_display_label``."""
    from agent_trajviz.insight.metrics import _clip_agent_label, effective_agent

    unique_ids = list(dict.fromkeys(agent_ids))
    if not unique_ids or not any(isinstance(s, dict) and s.get("is_sub_agent") for s in steps):
        return dict.fromkeys(unique_ids, None)

    by_sid: dict[str, list[tuple[str, str, list[Any]]]] = defaultdict(list)
    by_ea: dict[str, list[tuple[str, str, list[Any]]]] = defaultdict(list)
    states: dict[str, tuple[str, str, list[Any]]] = {}
    for aid in unique_ids:
        if not aid:
            continue
        sid, mode = (aid.split("::", 1)[0], aid.split("::", 1)[1].strip()) if "::" in aid else (aid, "")
        # [lane_sub, lane_parent, title, child_names]
        state: list[Any] = [False, False, "", set()]
        entry = (aid, mode, state)
        states[aid] = (sid, mode, state)
        by_sid[sid].append(entry)
        by_ea[aid].append(entry)
        if sid != aid:
            by_ea[sid].append(entry)

    parent_names: set[str] = set()
    sub_presets: set[str] = set()
    for s in steps:
        if not isinstance(s, dict):
            continue
        is_sub = bool(s.get("is_sub_agent"))
        step_mode = str(s.get("agent") or "").strip()
        if is_sub:
            if step_mode:
                sub_presets.add(step_mode)
        elif step_mode:
            parent_names.add(step_mode)

        step_sid = str(s.get("session_id") or "")
        ea = effective_agent(s)
        sid_matches = by_sid.get(step_sid)
        ea_matches = by_ea.get(ea)
        if not sid_matches and not ea_matches:
            continue
        role = s.get("role")
        is_compaction = bool(step_mode == "compaction" or role == "compaction" or s.get("is_compaction_checkpoint"))
        is_parent_role = role in ("assistant", "user", "compaction")
        seen_aids: set[str] | None = set() if (sid_matches and ea_matches) else None
        for group in (sid_matches, ea_matches):
            if not group:
                continue
            for aid, mode, state in group:
                if seen_aids is not None:
                    if aid in seen_aids:
                        continue
                    seen_aids.add(aid)
                if mode and step_mode and step_mode != mode and not is_compaction:
                    continue
                if is_sub:
                    state[0] = True
                    if step_mode and step_mode != "compaction":
                        state[3].add(step_mode)
                elif is_parent_role:
                    state[1] = True
                if not state[2]:
                    candidate = str(s.get("session_title") or "").strip()
                    if candidate:
                        state[2] = candidate

    out: dict[str, str | None] = {}
    for aid in unique_ids:
        if not aid:
            out[aid] = None
            continue
        sid, mode, (lane_sub, lane_parent, title, child_names) = states[aid]
        if lane_sub and not lane_parent:
            if title:
                out[aid] = _clip_agent_label(title, max_len)
            else:
                distinctive = [name for name in child_names if name not in parent_names]
                if len(distinctive) == 1:
                    out[aid] = _clip_agent_label(distinctive[0], max_len)
                else:
                    short = sid[:12] if len(sid) > 12 else sid
                    out[aid] = f"sub {short}" if short else _clip_agent_label(mode or aid, max_len)
        elif lane_parent and not lane_sub:
            if mode and mode not in sub_presets:
                out[aid] = _clip_agent_label(mode, max_len)
            else:
                out[aid] = "main"
        else:
            out[aid] = None
    return out


def _install_linear_agent_labels() -> None:
    """Replace 0.7.1's quadratic ``O(Steps * Agents)`` label scans with single-pass batch resolution."""
    if TRAJVIZ_VERSION != "0.7.1":
        return
    from agent_trajviz.insight import context_usage, metrics, timeline_agents

    if getattr(timeline_agents.bind_timeline_agents, "_trajviz_obs_linear", False):
        return

    orig_disambig_timeline = timeline_agents._disambiguate_timeline_labels
    orig_bind = timeline_agents.bind_timeline_agents
    orig_disambig_agents = metrics.disambiguate_agent_labels
    orig_disambig_pressure = context_usage._disambiguate_pressure_labels
    trunc_tl = timeline_agents._trunc_timeline_label
    tl_session = timeline_agents._timeline_id_session
    tl_agent_id_of = timeline_agents.timeline_agent_id_of
    pressure_agent = context_usage._pressure_agent
    as_text = context_usage.as_text

    @functools.wraps(orig_disambig_timeline)
    def fast_disambiguate_timeline_labels(ids: list[str], steps: list[dict]) -> dict[str, str]:
        tagged_map = _batch_tagged_subagent_labels(ids, steps)
        need_fallback: set[str] = set()
        raw: dict[str, str] = {}
        for aid in ids:
            if not aid:
                raw[aid] = "main"
            elif (tagged := tagged_map.get(aid)):
                raw[aid] = tagged
            else:
                mode = aid.split("::", 1)[1].strip() if "::" in aid else ""
                if mode:
                    raw[aid] = trunc_tl(mode)
                else:
                    need_fallback.add(aid)

        unnamed_roles: dict[str, set[Any]] = defaultdict(set)
        if need_fallback or len(ids) > 1:
            remaining = set(need_fallback)
            for s in steps:
                if not isinstance(s, dict):
                    continue
                raw_sid = s.get("session_id")
                if isinstance(raw_sid, str) and not s.get("agent"):
                    unnamed_roles[raw_sid].add(s.get("role"))
                if not remaining:
                    if len(ids) <= 1:
                        break
                    continue
                step_sid = raw_sid or ""
                name = str(s.get("agent") or "").strip()
                if step_sid in remaining and tl_session(step_sid) == step_sid:
                    if name:
                        raw[step_sid] = trunc_tl(name)
                    elif (title := str(s.get("session_title") or "").strip()):
                        raw[step_sid] = trunc_tl(title)
                    else:
                        short = step_sid[:12] if len(step_sid) > 12 else step_sid
                        raw[step_sid] = f"sub {short}"
                    remaining.discard(step_sid)
                if name and name in remaining:
                    raw[name] = trunc_tl(name)
                    remaining.discard(name)
            for aid in remaining:
                short = aid[:12] if len(aid) > 12 else aid
                raw[aid] = f"sub {short}"

        # Preserve exact insertion order of ids.
        ordered_raw = {aid: raw[aid] for aid in ids}
        counts = Counter(ordered_raw.values())
        session_counts = Counter((tl_session(aid), label) for aid, label in ordered_raw.items() if aid)
        out: dict[str, str] = {}
        for aid, label in ordered_raw.items():
            if counts[label] > 1 and aid:
                sid = tl_session(aid)
                if session_counts[sid, label] > 1:
                    mode = aid.partition("::")[2].strip()
                    if not mode:
                        roles = unnamed_roles.get(sid, set())
                        mode = "prompt" if roles == {"user"} else "default"
                        named_modes = {other.partition("::")[2].strip()
                                       for other, other_label in ordered_raw.items()
                                       if tl_session(other) == sid and other_label == label}
                        while mode in named_modes:
                            mode += " (no agent)"
                    label = f"{label} · {mode}"
                suffix = sid[-6:] if len(sid) > 6 else sid
                out[aid] = f"{label} ({suffix})"
            else:
                out[aid] = label
        return out

    @functools.wraps(orig_bind)
    def fast_bind_timeline_agents(steps: list[dict]):
        agent_id = tl_agent_id_of(steps)
        order: list[str] = []
        seen: set[str] = set()
        for s in steps:
            if not isinstance(s, dict):
                continue
            agent = agent_id(s)
            if agent not in seen:
                seen.add(agent)
                order.append(agent)
        if "" in seen and order[0] != "":
            order.remove("")
            order.insert(0, "")
        if not order:
            order = [""]
        color_map = {aid: i for i, aid in enumerate(order)}
        labels = fast_disambiguate_timeline_labels(order, steps)
        return color_map, labels, agent_id

    @functools.wraps(orig_disambig_agents)
    def fast_disambiguate_agent_labels(agent_ids: list[str], steps: list[dict], *,
                                       max_len: int = 20) -> dict[str, str]:
        tagged_map = _batch_tagged_subagent_labels(agent_ids, steps, max_len=max_len)
        raw: dict[str, str] = {}
        for aid in agent_ids:
            if not aid:
                raw[aid] = "main"
            elif (tagged := tagged_map.get(aid)):
                raw[aid] = tagged
            else:
                raw[aid] = aid[:8] + "\u2026" if len(aid) > 8 else aid
        counts = Counter(raw.values())
        out: dict[str, str] = {}
        for aid, label in raw.items():
            if counts[label] > 1 and aid:
                sid = aid.split("::", 1)[0] if "::" in aid else aid
                suffix = sid[-6:] if len(sid) > 6 else sid
                out[aid] = f"{label} ({suffix})"
            else:
                out[aid] = label
        return out

    @functools.wraps(orig_disambig_pressure)
    def fast_disambiguate_pressure_labels(agent_ids: list[str], steps: list[dict]) -> dict[str, str]:
        tagged_map = _batch_tagged_subagent_labels(agent_ids, steps)
        need_fallback = {aid for aid in agent_ids if aid and not tagged_map.get(aid)}
        first_name: dict[str, str] = {}
        first_title: dict[str, str] = {}
        if need_fallback:
            unresolved_name = set(need_fallback)
            for step in steps:
                if not isinstance(step, dict):
                    continue
                pa = pressure_agent(step)
                if pa not in unresolved_name:
                    continue
                name = as_text(step.get("agent"))
                if name:
                    first_name[pa] = name if len(name) <= 40 else name[:39] + "\u2026"
                    unresolved_name.discard(pa)
                    if not unresolved_name:
                        break
                    continue
                if pa not in first_title:
                    title = as_text(step.get("session_title"))
                    if title:
                        first_title[pa] = title if len(title) <= 40 else title[:39] + "\u2026"
        raw: dict[str, str] = {}
        for aid in agent_ids:
            if not aid:
                raw[aid] = "main"
            elif (tagged := tagged_map.get(aid)):
                raw[aid] = tagged
            elif aid in first_name:
                raw[aid] = first_name[aid]
            elif aid in first_title:
                raw[aid] = first_title[aid]
            else:
                raw[aid] = aid[:8] + "\u2026" if len(aid) > 8 else aid
        counts = Counter(raw.values())
        labels: dict[str, str] = {}
        for aid, label in raw.items():
            if counts[label] > 1 and aid:
                suffix = aid[-6:] if len(aid) > 6 else aid
                labels[aid] = f"{label} ({suffix})"
            else:
                labels[aid] = label
        return labels

    fast_bind_timeline_agents._trajviz_obs_linear = True
    timeline_agents._disambiguate_timeline_labels = fast_disambiguate_timeline_labels
    timeline_agents.bind_timeline_agents = fast_bind_timeline_agents
    metrics.disambiguate_agent_labels = fast_disambiguate_agent_labels
    context_usage._disambiguate_pressure_labels = fast_disambiguate_pressure_labels
    _rebind_symbol("_disambiguate_timeline_labels", orig_disambig_timeline, fast_disambiguate_timeline_labels)
    _rebind_symbol("bind_timeline_agents", orig_bind, fast_bind_timeline_agents)
    _rebind_symbol("disambiguate_agent_labels", orig_disambig_agents, fast_disambiguate_agent_labels)
    _rebind_symbol("_disambiguate_pressure_labels", orig_disambig_pressure, fast_disambiguate_pressure_labels)


def _install_cached_session_from_run() -> None:
    """Reuse the ``MAX_STEPS`` truncated trajectory slice across dashboard callbacks on the same run."""
    if TRAJVIZ_VERSION != "0.7.1":
        return
    from agent_trajviz.insight import session as insight_session

    original = insight_session.session_from_run
    if getattr(original, "_trajviz_obs_cached_slice", False):
        return
    loaded_cls = insight_session.LoadedSession

    @functools.wraps(original)
    def cached_session_from_run(run: Trajectory, path: str | None = None):
        max_steps = insight_session.MAX_STEPS
        steps_total = len(run.steps)
        truncated = steps_total > max_steps
        if truncated:
            slices = _TRUNCATED_RUNS.get(run)
            if slices is None:
                slices = _TRUNCATED_RUNS[run] = {}
            shown = slices.get(max_steps)
            if shown is None:
                shown = slices[max_steps] = replace(run, steps=run.steps[:max_steps])
        else:
            shown = run
        a = shown._analysis
        return loaded_cls(
            path=path if path is not None else (run.source or ""),
            raw=run.raw,
            steps=a.steps,
            steps_total=steps_total,
            format=run.format,
            message_rows=a.message_rows,
            metrics=a.metrics,
            verdicts=a.verdicts,
            agent_summaries=a.agent_summaries,
            step_analytics=a.step_analytics,
            wall_clock=a.wall_clock,
            tool_sequences=a.tool_sequences,
            failure_patterns=a.failure_patterns,
            file_interactions=a.file_interactions,
            target_files=a.target_files,
            failure_chains=a.failure_chains,
            chain_metrics=a.chain_metrics,
            clusters=a.clusters,
            performance_bottlenecks=a.performance_bottlenecks,
            diagnostic_metrics=a.diagnostic_metrics,
            pressure_series=a.pressure_series,
            pressure_choices=a.pressure_choices,
            show_root_cause=a.show_root_cause,
            plan_history=a.plan_history,
            plan_metrics=a.plan_metrics,
            fruitless_streaks=a.fruitless_streaks,
            tool_selection=a.tool_selection,
            edit_thrash=a.edit_thrash,
            repeated_searches=a.repeated_searches,
            oversized_outputs=a.oversized_outputs,
            blind_retries=a.blind_retries,
            user_repeats=a.user_repeats,
            unvalidated_writes=a.unvalidated_writes,
            redundant_re_reads=a.redundant_re_reads,
            phase_regressions=a.phase_regressions,
            premature_compactions=a.premature_compactions,
            compaction_aftermath=a.compaction_aftermath,
            truncated=truncated,
            run=run,
            shown=shown,
        )

    cached_session_from_run._trajviz_obs_cached_slice = True
    insight_session.session_from_run = cached_session_from_run
    _rebind_symbol("session_from_run", original, cached_session_from_run)


def inherit_truncated_run(source: Trajectory | None, target: Trajectory) -> None:
    """Propagate cached ``MAX_STEPS`` slices to a projection wrapper of the same trajectory."""
    if source is not None and (slices := _TRUNCATED_RUNS.get(source)) is not None:
        _TRUNCATED_RUNS[target] = slices


def _install_dsh_input_tracking() -> None:
    """Capture only files the native converter actually validated and merged."""
    from agent_trajviz.insight import loaders

    original = loaders._convert_dsh_to_internal
    if getattr(original, "_trajviz_obs_input_tracking", False):
        return
    if not {"events", "source_path", "child_event_lists"} <= inspect.signature(original).parameters.keys():
        raise BridgeError("unsupported_trajviz", "TrajViz's DeepSeek converter changed; update the plugin.")

    @functools.wraps(original)
    def convert(events, *, source_path=None, child_event_lists=None, child_warnings=None):
        result = original(events, source_path=source_path, child_event_lists=child_event_lists,
                          child_warnings=child_warnings)
        consumed = _CONSUMED_INPUTS.get()
        if consumed is not None and source_path:
            consumed.append(Path(source_path).absolute())
            consumed.extend(Path(path).absolute() for _, path in result.get("_dsh_merged_sources", []) if path)
        return result

    convert._trajviz_obs_input_tracking = True
    loaders._convert_dsh_to_internal = convert


def _install_native_record_filter() -> None:
    """Preserve source evidence at the shared native conversion seam, including uploads and ZIPs."""
    check_supported()
    from agent_trajviz.insight import loaders

    original = getattr(loaders, "convert_claude_code_events", None)
    if getattr(original, "_trajviz_obs_ui_filter", False):
        return
    required = {"events", "source_path", "child_event_lists", "child_warnings"}
    try:
        parameters = inspect.signature(original).parameters if callable(original) else {}
    except (TypeError, ValueError):
        parameters = {}
    if not required <= parameters.keys():
        raise BridgeError("unsupported_trajviz", "TrajViz's native Claude Code converter changed; "
                          "update the plugin before analyzing this session.")

    # The converter selects the last usage dictionary for each merged response.
    # Keep its selection and numeric representation, and carry only evidence flags.
    extract_usage = original.__globals__.get("_cc_extract_usage")
    build_step = original.__globals__.get("_cc_build_step")
    if not (callable(extract_usage) and callable(build_step)
            and {"_cc_extract_usage", "_cc_build_step"} <= set(original.__code__.co_names)):
        raise BridgeError("unsupported_trajviz", "TrajViz's native Claude Code usage conversion changed; "
                          "update the plugin before analyzing this session.")

    def observed_usage(usage):
        return {**extract_usage(usage), "_trajviz_obs_usage_gaps": claude_usage_gaps(usage)}

    def observed_step(parts, **kwargs):
        step = build_step(parts, **kwargs)
        if step.get("role") == "assistant":
            gaps = (kwargs.get("usage") or {}).get("_trajviz_obs_usage_gaps", [])
            step["_metrics_unavailable_fields"] = list(dict.fromkeys([*step["_metrics_unavailable_fields"], *gaps]))
        return step

    native_convert = _clone_native_function(original, {
        "_cc_extract_usage": observed_usage, "_cc_build_step": observed_step,
    })

    @functools.wraps(original)
    def convert(events, *, source_path=None, child_event_lists=None, child_warnings=None):
        if not isinstance(events, list):
            return original(events, source_path=source_path, child_event_lists=child_event_lists,
                            child_warnings=child_warnings)
        captured_facts = _CAPTURED_FACTS.get()
        if captured_facts is not None and (not source_path or "!/" not in str(source_path)):
            from .sidecars import scan_records

            captured_facts.append(scan_records(enumerate(events)))
        parent, ignored = normalize_native_records(events)
        children = {}
        for agent, bundle in (child_event_lists or {}).items():
            records = bundle.get("events") if isinstance(bundle, dict) else bundle
            if not isinstance(records, list):
                children[agent] = bundle
                continue
            records, child_ignored = normalize_native_records(records)
            ignored += child_ignored
            children[agent] = {**bundle, "events": records} if isinstance(bundle, dict) else records
        result = native_convert(parent, source_path=source_path, child_event_lists=children,
                                child_warnings=child_warnings)
        # Claude can send a separate image-source message to the model. Keep
        # that evidence in Workflow without counting it as a new human turn.
        companions = [row["uuid"] for row in parent if isinstance(row, dict) and row.get("type") == "user"
                      and row.get("isMeta") is True and row.get("turnCompanion") is True
                      and isinstance(row.get("uuid"), str) and row["uuid"]]
        if companions:
            result["_trajviz_obs_turn_companions"] = companions
        if ignored:
            result["_trajviz_obs_ignored_ui_records"] = ignored
        return result

    convert._trajviz_obs_ui_filter = True
    loaders.convert_claude_code_events = convert


def load_run(path: str, *, window_limit: int | None = None, current: bool = False,
             session_id: str | None = None) -> Trajectory:
    """``agent_trajviz.load(path)`` with the engine's window (when given) set before anything is computed.

    The installed TrajViz plugins are loaded first (:func:`load_plugins`). With *current* (the session being
    written), a file with no assistant step yet raises :class:`EmptySession` instead of TrajViz's ``LoadError``.
    """
    check_supported()
    load_plugins()
    if window_limit is not None and window_limit < 1:
        raise ValueError(f"window_limit must be a positive token count, not {window_limit}")
    if current:
        try:
            Path(path).stat()
        except FileNotFoundError as exc:
            # Claude can invoke the first /obs command before creating this session's transcript.
            raise EmptySession("The current session transcript has not been created yet.", path=path) from exc
    selected = resolve_input_path(path)
    captured = _CONSUMED_INPUTS.set([])
    facts_token = _CAPTURED_FACTS.set([])
    try:
        try:
            run = agent_trajviz.load(path, **({"session_id": session_id} if session_id is not None else {}))
        except LoadError as exc:
            if current and exc.code in _EMPTY_CODES:
                raise EmptySession(str(exc), path=exc.path or path) from exc
            raise
    finally:
        consumed = tuple(_CONSUMED_INPUTS.get() or ())
        captured_facts = tuple(_CAPTURED_FACTS.get() or ())
        _CONSUMED_INPUTS.reset(captured)
        _CAPTURED_FACTS.reset(facts_token)
    if current and not any(step.get("role") == "assistant" for step in run.steps):
        raise EmptySession("The current session has no assistant step yet.", path=path)
    if captured_facts:
        _TRANSCRIPT_FACTS[run] = captured_facts[-1]
    _INPUT_PATHS[run] = Path(path).absolute() if run.format == "dsh" and Path(path).is_dir() else selected
    if run.format == "otlp":
        _INPUT_FILES[run] = tuple(dict.fromkeys(_otlp_input_files(selected, run.raw)))
    elif run.format == "dsh":
        _INPUT_FILES[run] = tuple(dict.fromkeys([_INPUT_PATHS[run], *consumed]))
    if window_limit is not None:
        metadata = run.raw.get("metadata")
        if not isinstance(metadata, dict):
            metadata = run.raw["metadata"] = {}
        metadata["context_window_limit"] = window_limit
        _OVERRIDES[run] = window_limit
    return run


def resolve_input_path(path: str) -> Path:
    """Resolve a directory's selected input, even when its contents cannot be loaded as a trajectory."""
    check_supported()
    from agent_trajviz.insight.formats.claude_files import resolve_session_path
    from agent_trajviz.insight.formats.dsh_native import resolve_native_dsh_path
    from agent_trajviz.insight.formats.otlp_files import looks_like_otlp_source

    if Path(path).is_dir() and looks_like_otlp_source(path):
        return Path(path).absolute()
    native = resolve_native_dsh_path(path)
    if native:
        if Path(native).name != "session.jsonl":
            return Path(path).absolute()
        try:
            with open(native, "rb") as handle:
                header = json.loads(handle.readline(4096).decode("utf-8-sig"))
            from agent_trajviz.insight.loaders import detect_format

            if detect_format([header]) == "dsh":
                return Path(path).absolute()
        except (OSError, ValueError, UnicodeError):
            pass
    selected, _ = resolve_session_path(path)
    return Path(selected).absolute()


def _otlp_input_files(source: Path, raw: dict) -> list[Path]:
    """Actual capture inputs, excluding paths claimed by an exported trajectory."""
    files = [source]
    candidates = ([source / name for name in ("manifest.json", "otlp-manifest.json")
                   if (source / name).is_file()] if source.is_dir() else [source])
    if len(candidates) != 1 or candidates[0].suffix.lower() == ".zip":
        return files
    manifest_path = candidates[0]
    try:
        with manifest_path.open("rb") as handle:
            data = handle.read(1024 * 1024 + 1)
        if len(data) > 1024 * 1024:
            return files
        document = json.loads(data.decode("utf-8-sig"))
    except (OSError, ValueError, UnicodeError):
        return files
    if not isinstance(document, dict) or document.get("type") != "agent-trajviz-otlp-bundle":
        return files
    files.append(manifest_path)
    # Use the loaded manifest's member names, not absolute source_files labels.
    # A normalized export can retain an unrelated capture's provenance, but
    # its actual file above is not a manifest and never enters this branch.
    manifest = raw.get("_otel", {}).get("source", {}).get("manifest", {})
    if not isinstance(manifest, dict):
        return files
    for name in [*manifest.get("traces", []), *manifest.get("logs", [])]:
        if not isinstance(name, str) or not name or any(char in name for char in ("\\", "\x00", ":")):
            continue
        member = Path(name)
        if member.is_absolute() or any(part in {"", ".", ".."} for part in name.split("/")):
            continue
        files.append(manifest_path.parent / member)
    return files


def input_path(run: Trajectory) -> Path | None:
    """The file actually opened by :func:`load_run`, independent of an export's embedded provenance.

    Runs reconstructed from a saved current-session request use the original transcript assigned by the
    bridge. Other directly constructed trajectories retain their caller-supplied source as a fallback.
    """
    return _INPUT_PATHS.get(run) or (Path(run.source) if run.source else None)


def transcript_facts(run: Trajectory) -> Any:
    """Pre-scanned :class:`TranscriptFacts` captured during :func:`load_run`, when available."""
    return _TRANSCRIPT_FACTS.get(run)


def input_files(run: Trajectory) -> tuple[Path, ...]:
    """Actual protected inputs; exported provenance cannot name unrelated files."""
    from .outputs import session_files

    if run in _INPUT_FILES:
        return _INPUT_FILES[run]
    source = input_path(run)
    if source is None:
        return ()
    actual = source.resolve()
    if run.format == "otlp":
        files = [source]
        if source.is_dir():
            # Some callers retain a validated directory capture after its
            # manifest is removed. Only local regular members of that actual
            # input directory can be recovered from loader-produced labels.
            labels = run.raw.get("_otel", {}).get("source", {}).get("source_files", [])
            for label in labels[:256] if isinstance(labels, list) else []:
                if not isinstance(label, str):
                    continue
                member = Path(label)
                if not member.is_absolute():
                    member = source / member
                if not member.is_relative_to(source) or not member.resolve().is_relative_to(actual):
                    continue
                relative = member.relative_to(source)
                if any(source.joinpath(*relative.parts[:index]).is_symlink()
                       for index in range(1, len(relative.parts) + 1)):
                    continue
                if member.is_file():
                    files.append(member)
        return tuple(dict.fromkeys(files))
    metadata = run.raw.get("metadata")
    session_id = metadata.get("session_id") if isinstance(metadata, dict) else None
    files = [source, *session_files(actual, session_id=session_id if run.format == "claude_code" else None)]
    if run.format == "claude_code" and not actual.name.startswith("agent-"):
        files.extend(path for path in actual.parent.glob("agent-*.jsonl")
                     if not path.is_symlink() and path.is_file())
    return tuple(dict.fromkeys(files))


def window_info(run: Trajectory) -> dict[str, Any]:
    """``{"window", "window_source", "window_note"}``: ``override`` when :func:`load_run` set it, else TrajViz's."""
    if run in _OVERRIDES:
        return {"window": _OVERRIDES[run], "window_source": "override", "window_note": ""}
    stats = run.context_pressure()["stats"]
    return {"window": stats.get("window_limit"), "window_source": stats.get("window_source"),
            "window_note": stats.get("window_note") or ""}


def _dashboard_overview_presenter():
    from agent_trajviz.insight import formatting
    from agent_trajviz.insight.presenters import overview

    from .dashboard_issues import guided_issues_renderer
    from .dashboard_language import localize_kpis
    from .dashboard_metrics import format_behavioral_metrics, format_deep_dive_metrics, metric_strip
    from .native_quality import project_hotspots

    def rank_hotspots(rows, *, steps=None):
        # A user message's default zero is not a model token-load measurement.
        ranked_rows = [{**row, "tokens_total": None} if row["role"] == "user" and row["tokens_total"] == 0 else row
                       for row in rows]
        return project_hotspots(ranked_rows, steps=steps)

    native_hotspots = _clone_native_function(formatting._build_hotspots_md, {"hotspots": rank_hotspots})

    def render_hotspots(rows, *, steps=None):
        markdown = native_hotspots(rows, steps=steps)
        # The native latency/token tables stringify missing secondary values.
        markdown = re.sub(r"(?<=\| )None(?= \|)", "N/A", markdown)
        before_growth, growth_heading, growth = markdown.partition("\n\n**Top context-growth steps**")
        if "**Lowest cache read steps**" not in before_growth:
            before_growth += "\n\n**Lowest cache read steps**\n\n*No cache-read shares could be ranked.*"
        if not growth_heading:
            growth_heading = "\n\n**Top context-growth steps**"
            growth = "\n\n*No positive context growth could be measured between consecutive calls.*"
        return before_growth + growth_heading + growth

    def render_per_message(rows):
        return re.sub(r"(?m)^\| ([0-9]+) \|", lambda match: f"| {formatting._step_link_md(int(match[1]))} |",
                      formatting._build_per_message_md(rows))

    @functools.wraps(overview.build_overview_outputs)
    def build(session, **options):
        native = _clone_native_function(overview.build_overview_outputs, {
            "build_overview_issues_html": guided_issues_renderer(),
            "_build_hotspots_md": render_hotspots, "_build_per_message_md": render_per_message,
            "format_behavioral_md": format_behavioral_metrics,
            "format_performance_md": lambda metrics, clock: format_deep_dive_metrics(metrics, clock, session.message_rows),
        })
        result = native(session, **options)
        result["kpi_html"] = localize_kpis(result["kpi_html"])
        for key in ("diag_pressure_html", "metrics_text"):
            if isinstance(result.get(key), str):
                result[key] = result[key].replace(">n/a</span>", ">—</span>")
        if options.get("workflow_links", True):
            result["kpi_html"] = metric_strip(result["kpi_html"])
        return result

    return build


def write_dashboard_report(writer, source, *, dest, dark, inline_plotly):
    """Keep the token summary, charts, Deep Dive and Patterns consistent with the live dashboard."""
    from agent_trajviz.insight import report
    from agent_trajviz.insight.presenters import overview

    from .dashboard_language import localize_report, localized_warnings
    from .dashboard_metrics import token_summary_html
    from .dashboard_patterns import PATTERNS_CSS, render_patterns
    from .dashboard_step_charts import overview_figure
    from .dashboard_timeline import timeline_builder
    from .dashboard_ui import dark_mode_css

    def localized(session, **kwargs):
        def section(title, inner):
            if title == "Summary":
                # The native report omits the live token chart's coverage-aware summary.
                inner += token_summary_html(session)
            elif title == "Patterns":
                inner = render_patterns(session.shown, workflow_links=False) + inner
            return report._section(title, inner)

        def embedded_css():
            native = report._embedded_css().replace("@media (prefers-color-scheme: dark)", "@media not all")
            return native + "\n" + PATTERNS_CSS + "\n" + dark_mode_css()

        chart_outputs = _clone_native_function(overview.build_chart_outputs, {
            "build_execution_gantt_chart": timeline_builder(),
            "view_figure": overview_figure,
        })
        render = _clone_native_function(report.build_report_html, {
            "build_overview_outputs": _dashboard_overview_presenter(),
            "build_chart_outputs": chart_outputs,
            "load_warnings_html": localized_warnings,
            "_section": section, "_embedded_css": embedded_css,
        })
        return localize_report(render(session, **kwargs))

    write = _clone_native_function(writer, {"build_report_html": localized})
    return write(source, dest=dest, dark=dark, inline_plotly=inline_plotly)


def _dashboard_load_packer():
    """Apply evidence-aware presenters only to this app's initial and upload loads."""
    from agent_trajviz.insight.presenters import overview, workflow
    from agent_trajviz.insight.ui import load

    from .dashboard_language import localized_warnings
    from .dashboard_step_charts import overview_figure
    from .dashboard_timeline import timeline_builder
    from .dashboard_tokens import token_presenters
    from .native_quality import dashboard_field_observed
    from .workflow_details import detail_store

    def build_brief(session):
        return (project_brief(session.shown) if session.shown is not None
                else load.build_analysis_brief_from_session(session))

    clone = _clone_native_function
    workflow_outputs = clone(workflow.build_workflow_outputs, {
        "render_workflow_html": clone(workflow.render_workflow_html, {"field_observed": dashboard_field_observed}),
        "_prerender_step_details": detail_store,
    })
    packers = {
        "shell": clone(load.pack_shell, {"build_analysis_brief_from_session": build_brief}),
        "upload": clone(load.upload.pack_load, {"load_warnings_html": localized_warnings}),
        "workflow_tab": clone(load.workflow_tab.pack_load, {"build_workflow_outputs": workflow_outputs}),
        "overview_tab": clone(load.overview_tab.pack_load, {
            "build_overview_outputs": _dashboard_overview_presenter(),
            "build_chart_outputs": clone(overview.build_chart_outputs, {
                "build_execution_gantt_chart": timeline_builder(),
                "view_figure": overview_figure,
            }),
            **token_presenters(),
        }),
    }
    units = tuple(replace(unit, pack=packers.get(unit.name, unit.pack)) for unit in load.LOAD_UNITS)
    return clone(load.pack_load_outputs, {"collect_pack": clone(load.collect_pack, {"LOAD_UNITS": units})})


def dashboard_window_callback(callback: Callable, transcript: str, window: int | None, *,
                              session_id: str | None = None, display_path: str | None = None,
                              request_capture_root: Path | None = None,
                              request_session_id: str | None = None) -> Callable:
    """Give one Insight load callback defaults for its preloaded source only.

    TrajViz does not expose a dashboard loader option. Clone the two small function objects that
    dispatch loading, retaining their code and closures while replacing only their globals mappings.
    Other apps, library calls and files uploaded later keep TrajViz's original loader. Applying the
    metadata before ``session_from_run`` also gives issues and charts the same window as ``/obs``.
    """
    check_supported()
    load_plugins()
    from agent_trajviz.insight.session import LoadedSession, session_from_run
    from agent_trajviz.insight.session import LoadError as SessionLoadError
    from agent_trajviz.insight.ui import load as ui_load

    from .native_quality import project_dashboard_session

    if (not isinstance(callback, types.FunctionType) or callback.__name__ != "_do_load"
            or callback.__module__ != ui_load.__name__
            or callback.__globals__.get("do_load") is not ui_load.do_load
            or ui_load.do_load.__globals__.get("load_session") is not ui_load.load_session):
        raise BridgeError("dashboard_incompatible", "TrajViz's dashboard loader changed; cannot preserve the "
                          "selected session context. Update the plugin or use /obs context.")
    target = Path(display_path or transcript).resolve()
    native_load = ui_load.load_session
    default_session_id = session_id

    def load_native(path: str, format_hint: str, session_id: str | None):
        result = native_load(path, format_hint=format_hint, **({"session_id": session_id} if session_id else {}))
        return project_dashboard_session(result) if isinstance(result, LoadedSession) else result

    def load_selected(path: str, format_hint: str = "", *, session_id: str | None = None):
        if not path or Path(path).resolve() != target:
            return load_native(path, format_hint, session_id)
        selected_session_id = session_id or default_session_id
        try:
            run = load_run(transcript, window_limit=window, session_id=selected_session_id)
        except LoadError:
            # Keep TrajViz's format/read error classification and visible banners unchanged.
            return load_native(transcript, format_hint, selected_session_id)
        if format_hint in agent_trajviz.FORMATS and run.format != format_hint:
            return load_native(transcript, format_hint, selected_session_id)
        try:
            from .deveco_request_scope import bind_request_scope

            bind_request_scope(run, request_capture_root, request_session_id)
            return project_dashboard_session(session_from_run(run, transcript))
        except Exception as exc:  # noqa: BLE001 - same visible failure contract as the native loader
            return SessionLoadError(code="analysis_error", message=(
                f"The file loaded but could not be analysed ({type(exc).__name__}: {str(exc)[:160]})."))

    clone = _clone_native_function
    return clone(callback, {"do_load": clone(ui_load.do_load, {
        "load_session": load_selected, "pack_load_outputs": _dashboard_load_packer(),
    })})


def dashboard_server_options(port: int | None) -> dict[str, Any]:
    """The native dashboard's login and upload cap, pinned to loopback for plugin-managed servers."""
    check_supported()
    from agent_trajviz import _serve

    return _serve.server_kwargs(host="127.0.0.1", port=port, share=False,
                                max_file_size=_serve.DEFAULT_MAX_FILE_SIZE, auth=_serve.auth_from_env())


def attribution_identity_message(reason: str | None, *, browser: bool = False) -> str | None:
    """Explain an invalid inferred project-folder identity without changing its refusal."""
    if reason == "invalid agent id (must be a plain agent name)":
        action = ("Open the agent / instance / reference-data overrides and set Agent, Instance id, "
                  "and Reference data root to match the canonical reference run." if browser else
                  "Supply --reference-root, --agent, and --instance for its matching canonical reference run.")
        return "No gold-grounded attribution is available for this session. " + action
    return reason


def attribution_defaults(fmt: str | None, raw: dict, agent: str | None, instance_id: str | None) -> tuple[str | None, str | None]:
    """Use native OpenCode identities rather than immutable cache folder names."""
    if fmt in {"opencode", "deveco"}:
        if agent is None:
            agent = fmt
        if instance_id is None:
            metadata = raw.get("metadata")
            native_id = metadata.get("session_id") if isinstance(metadata, dict) else None
            if isinstance(native_id, str) and native_id.strip():
                instance_id = native_id
    return agent, instance_id


def attribution_message(text: str | None) -> str | None:
    """Use public attribution terminology without rewriting paths or upstream API identifiers."""
    if text is None:
        return None
    text = re.sub(r"(?<![\w/\\.-])AWE_DECAF_PATH(?![\w/\\-]|\.[\w])",
                  "TRAJVIZ_ATTRIBUTION_PATH", text)
    unavailable = re.fullmatch(
        r"(?:DECAF unavailable \()?DECAF (import|configuration) failed \((\w+)\)\)?", text,
        flags=re.IGNORECASE,
    )
    if unavailable:
        phase, error = unavailable.groups()
        if phase.lower() == "import":
            return (f"Bundled attribution engine unavailable ({error}). Reinstall TrajViz "
                    "and check TRAJVIZ_REFERENCE_ROOT for the reference data.")
        return f"Attribution configuration failed ({error}). Check TRAJVIZ_REFERENCE_ROOT."
    text = re.sub(r"(?<![\w/\\.-])decaf(?![\w/\\-]|\.[\w])", "attribution", text, flags=re.IGNORECASE)
    text = re.sub(r"(?<![\w/\\.-])AWE(?![\w/\\.-])", "attribution", text)
    text = re.sub(r"\b([Aa]) attribution\b", lambda match: match[1] + "n attribution", text)
    return re.sub(r"(^|[.!?]\s+|>\s*)attribution\b", lambda match: match[1] + "Attribution", text)


def _install_attribution_projection() -> None:
    """Keep OpenCode child identity distinct from its shared agent persona."""
    from agent_trajviz.awe import native

    original = native.project_native
    if getattr(original, "_trajviz_obs_thread_identity", False):
        return
    parameters = inspect.signature(original).parameters
    if (set(parameters) != {"run", "agent", "instance_id", "verify_source"}
            or parameters["verify_source"].kind is not inspect.Parameter.KEYWORD_ONLY
            or parameters["verify_source"].default is not True):
        raise BridgeError("unsupported_trajviz", "TrajViz's attribution projection changed; update the plugin.")

    @functools.wraps(original)
    def project(run, agent, instance_id, *, verify_source=True):
        result = original(run, agent, instance_id, verify_source=verify_source)
        if run.format in {"opencode", "deveco"}:
            rows = {row["index"]: row for row in run.steps}
            for step in result.steps:
                row = rows.get((step.source_ref or {}).get("workflow_step"), {})
                if row.get("is_sub_agent") and row.get("session_id"):
                    step.subagent_id = row["session_id"]
        return result

    project._trajviz_obs_thread_identity = True
    native.project_native = project


def install_attribution_guard() -> None:
    """Keep the bundled native-source gates and reject invalid numeric evidence.

    TrajViz certifies native tool evidence, reference identity and complete
    parent/child trees itself. The plugin only adds its strict JSON boundary
    and public terminology, without loading code from external checkouts.
    """
    check_supported()
    from agent_trajviz.insight import attribution

    _install_attribution_projection()
    native = attribution.diagnose
    if getattr(native, "_trajviz_obs_native_guard", False):
        return

    @functools.wraps(native)
    def guarded(*, agent, instance_id, source_path=None, fmt=None, expected_sha=None, merged_sources=0,
                reference_root=None):
        result = native(agent=agent, instance_id=instance_id, source_path=source_path, fmt=fmt,
                        expected_sha=expected_sha, merged_sources=merged_sources, reference_root=reference_root)
        if result.available and not _finite_attribution(result):
            return attribution.AttributionResult(False, mode=result.mode, agent=agent, instance_id=instance_id,
                reason="Attribution returned non-finite numeric evidence. No capability verdict was issued.")
        reason = attribution_message(result.reason)
        notes = [attribution_message(note) for note in result.notes]
        if reason != result.reason or notes != result.notes:
            result = copy.copy(result)
            result.reason, result.notes = reason, notes
        return result

    guarded._trajviz_obs_native_guard = True
    attribution.diagnose = guarded


def _finite_attribution(result) -> bool:
    """Invalid engine numbers cannot become capability grades or JSON NaN."""
    from dataclasses import asdict

    def finite(value):
        if isinstance(value, float):
            return math.isfinite(value)
        if isinstance(value, dict):
            return all(finite(item) for item in value.values())
        if isinstance(value, (list, tuple)):
            return all(finite(item) for item in value)
        return True

    return finite(asdict(result))


def llm_config_from_env(*, load_dotenv: bool = False) -> Any:
    """The LLM settings without importing the LLM's chart presenters.

    TrajViz's public ``llm`` module imports the issue presenter, which imports Pygments even when only
    ``[llm]`` was installed. Doctor must still describe that minimal environment, so use the same lightweight
    configuration functions its public wrapper calls, without loading the rendering stack.
    """
    check_supported()
    from agent_trajviz.insight.llm_config import load_env_files, resolve_analysis_config

    if load_dotenv:
        load_env_files()
    return resolve_analysis_config()


def llm_env_value(name: str) -> str:
    """An endpoint setting with the same scalar cleanup as TrajViz's analysis configuration."""
    import os

    check_supported()
    from agent_trajviz.insight.llm_config import _clean_env_scalar

    return _clean_env_scalar(os.environ.get(name, ""))


def protect_run_outputs(run: Trajectory, destinations: Iterable[Path]) -> None:
    """Protect the loaded transcript and its known sidecars from generated artifact paths.

    Use the selected input recorded at load time; an export's embedded ``source`` and ``_source_path`` may
    name unrelated files. Native Claude discovery also accepts the real session id's tree and old sibling
    agent logs, including when the parent transcript was renamed or reached through a symlink.
    """
    from .outputs import protect_inputs

    check_supported()
    protect_inputs(destinations, input_files(run))


@contextlib.contextmanager
def labeler_run(run: Trajectory) -> Iterator[None]:
    """Label the exact normalized steps already loaded, without reopening a changing runtime transcript.

    TrajViz's labeler accepts only a file, and its older internal loader cannot read public trajectory
    exports. Injecting its step-loading boundary supports both immutable cached exports and live inputs.
    The sidecar still records the original transcript path passed to ``label_trajectory``.
    """
    check_supported()
    from agent_trajviz.labeling import labeler

    from .label_quality import annotate_label

    original, serialize = labeler.load_all_steps, labeler._serialize_step
    if set(inspect.signature(serialize).parameters) != {"step", "fallback_index", "label", "label_source"}:
        raise BridgeError("unsupported_trajviz", "TrajViz's label serializer changed; update the plugin.")

    @functools.wraps(serialize)
    def serialize_step(step, *, fallback_index, label, label_source):
        return annotate_label(step, serialize(step, fallback_index=fallback_index, label=label,
                                              label_source=label_source))

    def load_steps(_path, *, output_path=None):
        if output_path is not None:
            protect_run_outputs(run, [Path(output_path)])
        return copy.deepcopy(run.steps)

    labeler.load_all_steps = load_steps
    labeler._serialize_step = serialize_step
    try:
        yield
    finally:
        labeler.load_all_steps = original
        labeler._serialize_step = serialize


@contextlib.contextmanager
def labeler_chat(chat: Callable[[str, str], str]) -> Iterator[None]:
    """Route the labeler's model calls to ``chat(system_prompt, user_message)`` for the duration.

    Both messages are redacted first, as ``call_llm`` itself does. The labeler's ``time`` is swapped for a
    stand-in whose ``sleep`` is a no-op (its retry and pacing sleeps), leaving the process-wide
    ``time.sleep`` alone.
    """
    check_supported()
    from agent_trajviz._redact import redact
    from agent_trajviz.labeling import labeler, llm

    original_call, original_time = llm.call_llm, labeler.time
    signature = inspect.signature(original_call)

    def call_llm(*args: Any, **kwargs: Any) -> str:
        bound = signature.bind(*args, **kwargs).arguments
        system_prompt, _ = redact(bound["system_prompt"])
        user_message, _ = redact(bound["user_message"])
        return chat(system_prompt, user_message)

    quiet_time = types.SimpleNamespace(**{name: getattr(original_time, name) for name in dir(original_time)
                                          if not name.startswith("__")})
    quiet_time.sleep = lambda seconds: None
    llm.call_llm, labeler.time = call_llm, quiet_time
    try:
        yield
    finally:
        llm.call_llm, labeler.time = original_call, original_time


@contextlib.contextmanager
def labeler_step_cap(max_steps: int, fallback: str, *, progress: Callable[[int], None] | None = None) -> Iterator[list[str]]:
    """Let the labeler's real ``call_llm`` classify only its first *max_steps* steps; later steps get *fallback*.

    Count entry into the labeler's per-step classifier, so retries stay in one step even when a small
    content limit gives different steps identical prompt text. Step *i* is session mode's prompt *i*.
    Yields a list that, on exit,
    holds ``"prompt <i>: <error class>"`` for each step whose last call raised (the class only, as the labeler
    logs it: a provider error can echo credentials or prompt text).
    """
    check_supported()
    from collections import Counter

    from agent_trajviz.labeling import labeler, llm

    original_call, original_classify = llm.call_llm, labeler._classify
    state = {"step": -1}
    attempted: list[str | None] = []
    failures: dict[int, str] = {}
    errors: list[str] = []

    @functools.wraps(original_classify)
    def classify(*args: Any, **kwargs: Any) -> Any:
        state["step"] += 1
        if state["step"] >= max_steps and attempted and all(failure is not None for failure in attempted):
            # Capped fallback records are not successful provider requests.
            # Abort before they can hide a failed real prefix and commit an
            # all-unknown replacement for an existing sidecar.
            summary = ", ".join(f"{name} ×{count}" for name, count in Counter(attempted).most_common())
            noun = "step" if len(attempted) == 1 else "steps"
            raise labeler.LabelingAborted(
                f"Labeling failed for all {len(attempted)} attempted {noun} ({summary}). "
                "Check the label model connection and request settings. No labels were written.")
        if progress and state["step"] < max_steps:
            progress(state["step"] + 1)
        result = original_classify(*args, **kwargs)
        if state["step"] < max_steps:
            attempted.append(result[1])
        return result

    def call_llm(*args: Any, **kwargs: Any) -> str:
        step = state["step"]
        if step >= max_steps:
            return fallback
        try:
            reply = original_call(*args, **kwargs)
        except Exception as exc:
            failures[step] = type(exc).__name__
            raise
        failures.pop(step, None)
        return reply

    llm.call_llm, labeler._classify = call_llm, classify
    try:
        yield errors
    finally:
        llm.call_llm, labeler._classify = original_call, original_classify
        errors.extend(f"prompt {step}: {name}" for step, name in sorted(failures.items()))


def _usage_counts(usage: Any) -> tuple[int, int] | None:
    """Prompt tokens include cached input. Anthropic reports those components separately."""
    if not isinstance(usage, dict):
        return None
    if "prompt_tokens" in usage:
        fields = [usage.get("prompt_tokens"), usage.get("completion_tokens")]
    else:
        fields = [usage.get("input_tokens"), usage.get("cache_read_input_tokens", 0),
                  usage.get("cache_creation_input_tokens", 0), usage.get("output_tokens")]
    if any(type(n) is not int or n < 0 or n > 2**53 - 1 for n in fields) or not any(fields):
        return None
    return sum(fields[:-1]), fields[-1]


@contextlib.contextmanager
def model_usage(model: str, base_url: str) -> Iterator[dict]:
    """Observe numeric usage before TrajViz's text-only HTTP clients discard it.

    A bridge command owns a single short-lived process. Only observe its model calls
    on this thread. Keep TrajViz responsible for redaction, HTTP, errors and retries.
    """
    import threading

    import requests

    original = requests.post
    owner = threading.get_ident()
    attempted = 0
    counts: list[tuple[int, int]] = []
    result: dict = {}

    @functools.wraps(original)
    def post(url, *args, **kwargs):
        nonlocal attempted
        body = kwargs.get("json")
        if (threading.get_ident() != owner or not isinstance(body, dict) or body.get("model") != model
                or "messages" not in body or not str(url).startswith(base_url.rstrip("/") + "/")):
            return original(url, *args, **kwargs)
        attempted += 1
        reply = original(url, *args, **kwargs)
        if 200 <= reply.status_code < 300:
            try:
                values = _usage_counts(reply.json().get("usage"))
            except (AttributeError, ValueError, TypeError, RecursionError):
                values = None
            if values is not None:
                counts.append(values)
        return reply

    requests.post = post
    try:
        yield result
    finally:
        requests.post = original
        if counts:
            inputs, outputs = map(sum, zip(*counts, strict=True))
            coverage = "" if len(counts) == attempted else f" · partial ({len(counts)}/{attempted} attempts)"
            result.update(usage={"input_tokens": inputs, "output_tokens": outputs,
                                 "reported": len(counts), "attempts": attempted},
                          usage_text=f"Usage · {inputs:,} input · {outputs:,} output tokens{coverage}")
        elif attempted:
            result["usage_text"] = "Token usage unavailable from this provider."
