"""Ranked Patterns for the live dashboard and its standalone HTML export."""

from __future__ import annotations

import inspect
from dataclasses import replace
from functools import wraps
from uuid import uuid4

from agent_trajviz.i18n import paired_text

from .pattern_insights import bilingual_insights

_PATTERN_LABELS = {
    "Tool Sequence Patterns": "工具序列模式",
    "Failure Patterns": "失败模式",
    "Anti-Pattern Summary": "反模式摘要",
}


def _count_pattern_items(tool_html: object, failure_html: object, antipattern_html: object) -> tuple[int, int, int]:
    return (
        str(tool_html or "").count("<tr style='border-bottom:"),
        str(failure_html or "").count("class='overview-card'"),
        str(antipattern_html or "").count("border-left:3px solid "),
    )

PATTERNS_CSS = """
.obs-patterns { color:var(--ov-text); overflow-wrap:anywhere; }
.obs-patterns ol { display:grid; gap:10px; padding:0; margin:8px 0; list-style:none;
  grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr)); }
.obs-patterns li { margin:0; padding:12px 14px; line-height:1.5; min-width:0;
  border:1px solid var(--ov-border); border-radius:8px; }
.obs-patterns .obs-pattern-heading { display:flex; align-items:baseline; justify-content:space-between;
  flex-wrap:wrap; gap:4px 12px; }
.obs-patterns .obs-pattern-links { display:flex; flex-wrap:wrap; gap:6px; font-variant-numeric:tabular-nums; }
.obs-patterns a.insight-step-link { display:inline-block; padding:2px 6px; border:1px solid var(--ov-border);
  border-radius:5px; color:var(--ov-accent); text-decoration:underline; }
.obs-patterns .obs-pattern-evidence { margin:5px 0; color:var(--ov-muted); }
"""


def render_patterns(run, *, workflow_links: bool, counts: tuple[int, int, int] | None = None) -> str:
    """Only live sessions have a Workflow destination for cited steps."""
    if run is None:
        return ""
    counts_attr = (
        f" data-obs-pattern-counts='{counts[0]},{counts[1]},{counts[2]}'"
        if counts is not None else ""
    )
    findings = bilingual_insights(run)
    if not findings["en"]:
        empty = paired_text("No clear patterns in the recorded steps.", "已记录的步骤中没有明显的行为模式。")
        return f"<div class='obs-patterns'{counts_attr}>{empty}</div>" if counts_attr else empty
    available = {step["index"] for step in run.steps}
    cards = []
    for rank, (en, zh) in enumerate(zip(findings["en"], findings["zh"], strict=True), 1):
        links = []
        for step in en["steps"]:
            if type(step) is int and step in available:
                links.append(f"<a class='insight-step-link' href='#tv-step-{step}'>#{step}</a>"
                             if workflow_links else f"<span>#{step}</span>")
        citations = (f"<span class='obs-pattern-links'>{paired_text('Steps', '步骤')} {''.join(links)}</span>"
                     if links else "")
        cards.append(
            "<li><div class='obs-pattern-heading'>"
            f"<strong>{rank}. {paired_text(en['title'], zh['title'])}</strong>{citations}</div>"
            f"<div class='obs-pattern-evidence'>{paired_text(en['evidence'], zh['evidence'])}</div>"
            f"<div><strong>{paired_text('Next', '建议')}</strong> · {paired_text(en['action'], zh['action'])}</div></li>"
        )
    return (f"<div class='obs-patterns'{counts_attr}><strong>" + paired_text("What to check first", "优先检查")
            + "</strong><ol>" + "".join(cards) + "</ol></div>")


def mount_patterns(app) -> None:
    """Replace the hidden tab's subtitle, preserving its native detail tables."""
    import gradio as gr

    loader = next(entry for entry in app.fns.values() if getattr(entry.fn, "__name__", "") == "_do_load")
    original = loader.fn
    slots = inspect.getclosurevars(inspect.unwrap(original)).nonlocals["slots"]
    tab = slots["patterns_tool_html"].parent.parent
    tab.visible = True
    accordions = [child for child in tab.children if isinstance(child, gr.Accordion)]
    for child in accordions:
        child.open = False
        child.elem_classes = [*(child.elem_classes or []), "obs-pattern-accordion"]
    base_labels = [str(child.label or "") for child in accordions]
    summary = next(child for child in tab.children if isinstance(child, gr.HTML))
    summary.value = paired_text("Load a session to inspect patterns.", "加载会话后可查看行为模式。")
    with app:
        counts_state = gr.State(None)

    @wraps(original)
    def load(*args, **kwargs):
        outputs = original(*args, **kwargs)
        run = outputs[slots["state_run"]]
        shown = outputs[slots["state_steps"]]
        # TrajViz retains the full run for comparisons, but caps the steps in Workflow.
        if run is not None and len(run.steps) > len(shown):
            run = replace(run, steps=run.steps[:len(shown)])
        counts = None
        if run is not None:
            counts = _count_pattern_items(
                outputs.get(slots.get("patterns_tool_html")),
                outputs.get(slots.get("patterns_failure_html")),
                outputs.get(slots.get("antipattern_summary_html")),
            )
            outputs[counts_state] = (uuid4().hex, counts)
        else:
            outputs[counts_state] = None
        outputs[summary] = render_patterns(run, workflow_links=True, counts=counts)
        return outputs

    loader.outputs = [*loader.outputs, summary, counts_state]
    loader.fn = load

    restore_entry = next((entry for entry in app.fns.values()
                          if getattr(entry.fn, "__module__", "") == "agent_trajviz.i18n.ui"
                          and getattr(entry.fn, "__name__", "") == "restore"
                          and len(entry.outputs) >= 2), None)
    selector = restore_entry.outputs[0] if restore_entry is not None else None
    locale_state = restore_entry.outputs[1] if restore_entry is not None else None
    if accordions and len(accordions) == 3 and locale_state is not None:
        def update_accordion_labels(state, language):
            chinese = language != "en"
            counts = state[1] if isinstance(state, tuple) and len(state) == 2 else None
            updates = []
            for idx, en in enumerate(base_labels):
                title = _PATTERN_LABELS.get(en, en) if chinese else en
                label = f"{title} ({counts[idx]})" if counts is not None else title
                updates.append(gr.update(label=label))
            return tuple(updates)

        with app:
            counts_state.change(update_accordion_labels, [counts_state, locale_state], accordions,
                                api_name=False, api_visibility="private", show_progress="hidden")
            locale_state.change(update_accordion_labels, [counts_state, locale_state], accordions,
                                api_name=False, api_visibility="private", show_progress="hidden")
            if selector is not None:
                selector.input(update_accordion_labels, [counts_state, selector], accordions,
                               api_name=False, api_visibility="private", show_progress="hidden")
