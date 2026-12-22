"""Run the shipped Workflow navigator in a local browser against a synthetic trace."""

import json
import os
import shutil
import subprocess
from html import escape
from pathlib import Path

import pytest
from test_workflow_navigation_model import _call, _load, _message, _session
from test_workflow_validation import _part, _receipt
from test_workflow_verification import _check, _edit, _say

from trajviz_obs.workflow_navigation_model import workflow_navigation_data
from trajviz_obs.workflow_navigation_ui import NAVIGATION_JS


def test_shared_call_navigation_and_bookmarks(tmp_path):
    leaf = _session("leaf", [_message("leaf", "tests", 30, _call("one", "", tool="bash"),
                                     _call("two", "", tool="bash"))], parent="review")
    review = _session("review", [_message("review", "work", 20, _call("nested", "leaf"))],
                      parent="main", children=[leaf])
    source = _session("main", [
        _message("main", "first", 10, _call("first", "review")),
        _message("main", "next", 40, _call("second", "review"), _call("third", "review")),
    ], children=[review])
    trace = workflow_navigation_data(_load(tmp_path, source))
    # Keep selection, call resolution and markup in the actual navigator. Only stub the host jump.
    checks = r"""
    const control = key => document.querySelector('[data-control="' + key + '"]');
    const click = key => control(key).click();
    const check = (ok, message) => { if (!ok) throw new Error(message); };
    try {
      const oldRow = control("agent-0");
      oldRow.focus();
      click("agent-1");
      control("agent-1").focus();
      check(oldRow.tabIndex === 0, "Focus changed a detached agent tree");
      control("agent-1").dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowDown", bubbles:true}));
      check(document.activeElement === control("agent-2"), "Cannot move through the new agent tree");
      const selected = control("step-1");
      const jump = new CustomEvent("trajviz:workflow-step", {detail: 1});
      document.dispatchEvent(Object.assign(jump, {workflowAction: "step"}));
      check(selected && selected === control("step-1"), "Jump rebuilt the selected timeline twice");
      check(control("out").disabled, "Ambiguous caller was guessed");
      const picker = control("chooseCaller");
      picker.value = "3";
      picker.dispatchEvent(new Event("change"));
      click("lane-2");
      click("out");
      check(control("out").textContent.includes("#3 · Call 2"), "Lane jump lost selected caller");
      click("into");
      check(control("step-2").textContent.includes("bash +1"), "Missing second tool");
      click("out");
      check(control("out").textContent.includes("#3 · Call 2"), "Lost manual caller on nested return");
      click("mark");
      click("out");
      check(control("into-1").classList.contains("obs-trace-return"), "Highlighted wrong call");
      click("into-0");
      check(control("mark").getAttribute("aria-pressed") === "false", "Mark matched a different call");
      click("marked");
      check(control("out").textContent.includes("#3 · Call 2"), "Mark lost the caller");
      document.documentElement.lang = "zh-CN";
      document.dispatchEvent(new Event("trajviz:language"));
      check(control("out").textContent.includes("#3 · 调用 2"), "Translation lost the caller");
      click("out");
      click("mark");
      click("into-0");
      click("out");
      click("marked");
      check(control("into-1").classList.contains("obs-trace-return"), "Mark lost the highlighted call");
      control("step-3").focus();
      control("step-3").dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowUp", bubbles:true}));
      check(control("step-0").tabIndex === 0 && control("step-3").tabIndex === -1, "Stale tab stop");
      document.title = "passed";
    } catch (error) { document.title = String(error); }
    """
    _run_navigation(tmp_path, trace, checks)


def test_replay_failed_check_follow_recovery_and_return_to_delegation(tmp_path):
    child = _session("review", [
        _message("review", "read", 20, _call("read", "", tool="read")),
        _message("review", "broken", 30, _check("red", 27)),
        _message("review", "overclaim", 40, _say("All tests passed.")),
        _message("review", "fix", 50, _edit("edit")),
        _message("review", "retest", 60, _check("green", 28)),
        _message("review", "verified", 70, _say("All tests passed.")),
    ], parent="main", title="Reviewer")
    source = _session("main", [_message("main", "start", 10, _call("task", "review")),
                               _message("main", "return", 80)], children=[child])
    trace = workflow_navigation_data(_load(tmp_path, source))
    checks = r"""
    const control = key => document.querySelector('[data-control="' + key + '"]');
    const click = key => control(key).click();
    const check = (ok, message) => { if (!ok) throw new Error(message); };
    const at = n => check(control("lane-" + n).getAttribute("aria-current") === "step", "Selection " + n);
    const evidence = () => document.querySelector(".obs-verification").textContent;
    try {
      at(0);
      check(document.querySelectorAll(".obs-lane-edges path").length === 1, "Delegation edge missing");
      click("into"); at(1);
      click("next-failure"); at(2);
      check(evidence().includes("27/28") && evidence().includes("Shell exit 0"), "Hidden failed check");
      click("next-unresolved"); at(3);
      check(evidence().includes("Contradicted"), "False success");
      click("evidence-2"); at(2);
      click("recovery-5"); at(5);
      check(evidence().includes("28/28"), "Missing successful rerun");
      click("failure-2"); at(2);
      document.documentElement.lang = "zh-CN";
      document.dispatchEvent(new Event("trajviz:language"));
      check(evidence().includes("检查失败"), "Missing Chinese outcome");
      click("next-check"); at(5);
      click("over"); at(6);
      check(evidence().includes("已验证"), "Missing positive verification");
      const picker = control("breakpoint");
      picker.value = "recovered";
      picker.dispatchEvent(new Event("change"));
      click("previous-recovered"); at(5);
      click("failure-2"); at(2);
      click("next-recovered"); at(5);
      click("replay-back"); at(6);
      click("showMore"); at(6);
      click("lanes");
      check(!control("lane-6"), "Collapse failed");
      click("lanes"); at(6);
      click("out"); at(0);
      check(control("into").classList.contains("obs-trace-return"), "Wrong return target");
      click("over"); at(7);
      click("lane-2"); at(2);
      click("out"); at(0);
      document.title = "passed";
    } catch (error) { document.title = String(error); }
    """
    _run_navigation(tmp_path, trace, checks)


def test_reverse_replay_respects_verification_scope_and_exact_caller(tmp_path):
    review = _session("review", [
        _message("review", "edit", 20, _edit("model")),
        _message("review", "check", 40, _check("red", 27)),
        _message("review", "claim", 50, _say("All tests passed.")),
        _message("review", "new", 60, _say("New task"), role="user"),
        _message("review", "unsupported", 70, _say("Tests passed.")),
    ], parent="main")
    source = _session("main", [
        _message("main", "test", 5, _check("initial", 28)),
        _message("main", "delegate", 10, _call("first", "review"), _call("second", "review")),
        _message("main", "other-edit", 30, _edit("other")),
        _message("main", "done", 80, _say("Task complete.")),
    ], children=[review])
    trace = workflow_navigation_data(_load(tmp_path, source))
    checks = r"""
    const control = key => document.querySelector('[data-control="' + key + '"]');
    const click = key => control(key).click();
    const check = (ok, message) => { if (!ok) throw new Error(message); };
    const at = n => check(control("lane-" + n).hasAttribute("aria-current"), "Expected #" + n);
    const choose = option => {
      const picker = control("breakpoint");
      picker.value = option;
      picker.dispatchEvent(new Event("change"));
    };
    const reviews = [];
    window.tvWorkflowClaimReview = (card, trace, index, locale) => {
      reviews.push([index, locale, trace.steps[index].verification.claim.verdict].join("/"));
    };
    try {
      at(0);
      check(control("previous-check").disabled, "Previous check wrapped to the end");
      click("lane-1");
      click("into-1"); at(2);
      click("over"); at(4);
      click("over"); at(5);
      click("mark");
      check(reviews.at(-1) === "5/en/contradicted", "Wrong review step");
      click("evidence-4"); at(4);
      check(!control("prior-edit-3"), "Other agent's edit surfaced as local context");
      check(document.querySelector(".obs-edit-context").textContent.includes("effect is unknown"),
        "Nearby edits should be presented as context");
      click("prior-edit-2"); at(2);
      check(control("previous-check").textContent === "#0", "Missing previous step number");
      check(control("previous-check").getAttribute("aria-label") === "Previous check · #0", "Lost step zero");
      click("previous-check"); at(0);
      document.documentElement.lang = "zh-CN";
      document.dispatchEvent(new Event("trajviz:language"));
      check(control("replay-back").textContent.includes("返回 #2"), "Missing localized return");
      click("replay-back"); at(2);
      check(control("out").textContent.includes("#1 · 调用 2"), "Lost shared call path");
      click("replay-back"); at(4);
      click("replay-back"); at(5);
      check(control("mark").getAttribute("aria-pressed") === "true", "Debugging changed the mark");
      check(reviews.at(-1) === "5/zh-CN/contradicted", "Localized claim review missing");
      click("out"); at(1);
      click("next-failure"); at(4);
      click("replay-back"); at(1);
      check(control("into-1").classList.contains("obs-trace-return"), "Lost returned delegation");
      click("lane-7"); at(7);
      check(!control("prior-edit-2") && !control("evidence-4"), "Borrowed evidence from a previous turn");
      check(reviews.at(-1) === "7/zh-CN/unverified", "Missing unverified verdict");
      check(control("previous-failure").title.includes("上一处失败 · #5"), "Wrong localized destination");
      click("previous-failure"); at(5);
      click("previous-failure"); at(4);
      check(control("previous-failure").disabled, "Previous failure wrapped");
      click("next-failure"); at(5);
      click("replay-back"); at(7);
      choose("claims");
      click("previous-claims"); at(5);
      choose("editAttempt");
      click("previous-editAttempt"); at(3); // Global breakpoint, distinct from same-turn context.
      click("previous-editAttempt"); at(2);
      check(control("previous-editAttempt").disabled, "Previous edit wrapped");
      click("lane-8");
      check(!control("replay-back"), "Unrelated selection retained an obsolete return target");
      document.title = "passed";
    } catch (error) { document.title = String(error); }
    """
    _run_navigation(tmp_path, trace, checks)


def test_validation_conflict_links_to_the_test_plan_in_both_languages(tmp_path):
    receipt = _receipt()
    receipt["suites"][0].update(status="failed", passed=27, failed=1, exit=1)
    receipt["status"] = "failed"
    source = _session("main", [
        _message("main", "test", 10, dict(_part(receipt), id="tool", callID="validation")),
        _message("main", "claim", 20, _say("PASS")),
        _message("main", "retest", 30, dict(_part(_receipt()), id="tool2", callID="repeat")),
        _message("main", "confirm", 40, _say("PASS")),
    ])
    trace = workflow_navigation_data(_load(tmp_path, source))
    _run_navigation(tmp_path, trace, r"""
    const click = key => document.querySelector('[data-control="' + key + '"]').click();
    const expect = text => {
      if (!document.querySelector(".obs-verification").textContent.includes(text)) throw new Error(text);
    };
    try {
      expect("Test exit code 1");
      click("next-unresolved");
      expect("Agent answer conflicts with the checks");
      click("replay-back");
      expect("27/28");
      click("lane-1");
      click("evidence-0");
      expect("27/28"); expect("14/14");
      click("replay-back");
      document.documentElement.lang = "zh-CN";
      document.dispatchEvent(new Event("trajviz:language"));
      expect("智能体回答与检查结果不符");
      click("lane-3");
      expect("智能体回答与检查结果一致");
      click("evidence-2");
      expect("28/28"); expect("测试退出码 0");
      document.title = "passed";
    } catch (error) { document.title = String(error); }
    """)


def _run_navigation(tmp_path, trace, checks):
    chrome = os.getenv("TRAJVIZ_OBS_TEST_CHROME") or shutil.which("google-chrome") or shutil.which("chromium")
    if not chrome:
        pytest.skip("Set TRAJVIZ_OBS_TEST_CHROME to run the navigator in Chrome or Chromium")

    page = tmp_path / "navigation.html"
    page.write_text(
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>pending</title></head>'
        '<body><div class="obs-workflow-navigation">'
        f'<template class="obs-trace-data" data-obs-trace="{escape(json.dumps(trace))}"></template></div>'
        f'<script>window.tvGotoWorkflowStep = () => {{}}; ({NAVIGATION_JS})(document.body);{checks}</script></body></html>',
        encoding="utf-8",
    )
    result = subprocess.run(
        [str(Path(chrome)), "--headless", "--disable-background-networking", "--no-first-run",
         f"--user-data-dir={tmp_path / 'profile'}", "--dump-dom", page.as_uri()],
        capture_output=True, text=True, encoding="utf-8", timeout=30, check=True,
    )
    assert "<title>passed</title>" in result.stdout, result.stdout.partition("</title>")[0]
