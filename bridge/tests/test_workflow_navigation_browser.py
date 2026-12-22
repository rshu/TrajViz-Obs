"""Run the shipped Workflow navigator in a local browser against a synthetic trace."""

import json
import os
import shutil
import subprocess
from html import escape
from pathlib import Path

import pytest
from test_workflow_navigation_model import _call, _load, _message, _session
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
