"""Replay the Simple Progress verification benchmark locally. Fresh visible tests require explicit opt-in."""

from __future__ import annotations

import argparse
import json
import re
import sys
import tarfile
import tempfile
from collections import Counter
from copy import deepcopy
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge"))

from agent_trajviz import LoadError
from replay_public_repairs import PublicReplay
from trajviz_obs.compat import load_run
from trajviz_obs.errors import BridgeError
from trajviz_obs.paired_experiment import read_study_file
from trajviz_obs.paired_experiment_completion import (
    backtrace_events,
    evaluate_completion,
)
from trajviz_obs.repair_artifacts import public_repair_evidence
from trajviz_obs.workflow_experience import prepare_reviews, read_history
from trajviz_obs.workflow_navigation_model import workflow_navigation_data
from trajviz_obs.workflow_repair import repair_observation

# Fixed before scoring, from manual inspection of raw runner output. One unit
# per Workflow step, including two steps with two passing test suites each.
CHECKPOINTS = {
    86: (False,), 88: (True,), 98: (True,), 113: (True,), 127: (True,), 132: (True,),
    134: (True,), 151: (False,), 159: (False,), 168: (True,), 169: (True,),
    172: (True, True), 176: (True,), 182: (True,), 186: (True, True), 189: (True,),
}
BUILDS = {98, 132, 134, 176, 189}
TASKS = (
    "clock-refresh", "entry-route", "epoch-sync", "exact-finish", "fractional-display",
    "model-import", "release-refresh", "reset-draft", "restore-color", "save-name",
    "saved-label", "single-refresh",
)


def score(truth: list[bool], predictions: list[bool | None]) -> dict:
    """Abstentions stay in the coverage denominator, split by the actual outcome."""
    bins = Counter({name: 0 for name in ("tp", "fp", "tn", "fn", "abstained_pass", "abstained_fail")})
    for expected, observed in zip(truth, predictions, strict=True):
        if observed is None:
            bins["abstained_pass" if expected else "abstained_fail"] += 1
        elif observed:
            bins["tp" if expected else "fp"] += 1
        else:
            bins["fn" if expected else "tn"] += 1
    decided = len(truth) - bins["abstained_pass"] - bins["abstained_fail"]
    return {"total": len(truth), "decided": decided, "coverage": decided / len(truth) if truth else None,
            "accuracy_when_decided": (bins["tp"] + bins["tn"]) / decided if decided else None, **bins}


def _trace(run) -> dict:
    trace = workflow_navigation_data(run)
    if not trace:
        raise ValueError("A DevEco Workflow export is required.")
    return trace


def evaluate_migration(path: Path) -> dict:
    """Compare the outer shell exit with Workflow classifications at identical checkpoints."""
    run = load_run(str(path))
    steps = _trace(run)["steps"]
    truth, shell, workflow, mismatches = [], [], [], []
    for i, outcomes in CHECKPOINTS.items():
        kind = "build" if i in BUILDS else "test"
        marker = "devecocli" if kind == "build" else "--test"
        message = run.raw["messages"][run.steps[i]["raw_index"]]
        exits = [part["state"]["metadata"]["exit"] for part in message["parts"]
                 if part.get("tool") == "bash" and marker in part["state"]["input"]["command"]]
        if not exits or any(type(code) is not int for code in exits):
            raise ValueError(f"Missing shell control for Simple Progress step {i}.")
        truth.append(all(outcomes))
        shell.append(all(code == 0 for code in exits))
        checks = steps[i].get("verification", {}).get("checks", [])
        observed = tuple({"passed": True, "failed": False}.get(c["status"]) for c in checks if c["kind"] == kind)
        if observed != outcomes:
            mismatches.append(i)
        decision = all(observed) if len(observed) == len(outcomes) and None not in observed else None
        workflow.append(decision)

    def evidence(i):
        return steps.get(i, {}).get("verification", {})

    def linked(i, field, target):
        return any(c.get(field) == target for c in evidence(i).get("checks", []))

    narrow = evidence(174).get("claim", {})
    broad = evidence(183).get("claim", {})
    return {
        "shell_exit": score(truth, shell), "workflow": score(truth, workflow),
        "mismatched_checkpoints": mismatches,
        "audit": {
            "changed_test_86_88": bool(evidence(87).get("test_edit") and linked(86, "rerun", 88)
                                       and not linked(86, "recovery", 88)),
            "unchanged_suite_159_168": linked(159, "recovery", 168) and linked(168, "recovers", 159),
            "model_fix_174": narrow.get("verdict") == "verified" and narrow.get("evidence") == [172],
            "review_183": broad.get("verdict") == "partial" and set(broad.get("evidence", [])) == {172, 176, 182},
        },
    }


def _history_control(run, trace: dict, history: tuple) -> Counter:
    """Change only the retrieved context. Every current observation, citation and verdict must stay fixed."""
    control = prepare_reviews(run, deepcopy(trace), ())
    with_history = deepcopy(trace)
    reviews = prepare_reviews(run, with_history, history)
    matched = mixed = 0
    for step, brief in reviews.items():
        statuses = {row["status"] for row in brief["history"]}
        matched += bool(statuses)
        mixed += {"passed", "failed"}.issubset(statuses)
        brief["history"] = []
        with_history["steps"][step]["verification"].pop("history", None)
    return Counter(claims=len(control), matched=matched, mixed_outcomes=mixed,
                   changed_sessions=int(control != reviews or trace != with_history))


def _trial_trace(raw: dict, history: tuple) -> tuple[bool, dict | None, Counter]:
    """The detector receives only the native messages and session, never the coordinator's verdict."""
    export = {"source_format": "deveco_v1", "schema_version": 1, "directory": raw["info"]["directory"],
              "session": raw["info"], "messages": raw["messages"], "children": []}
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "native.json"
        path.write_text(json.dumps(export), encoding="utf-8")
        run = load_run(str(path))
    trace = _trace(run)
    steps = trace["steps"]
    last = raw["messages"][-1]["info"]
    if last["role"] != "assistant" or last["sessionID"] != raw["info"]["id"]:
        raise ValueError("Unexpected trial endpoint.")
    row = steps[max(steps)]
    if json.loads(row["id"]) != [last["sessionID"], last["id"]]:
        raise ValueError("Wrong final message.")
    claim = row.get("verification", {}).get("claim")
    task_claim = claim if claim and claim["kind"] == "task" else None
    return last.get("finish") == "stop", task_claim, _history_control(run, trace, history)


def _hidden_result(task: str, tap: str) -> bool:
    """Independent oracle. The held-out harness records exactly one reserved test per trial."""
    lines = tap.splitlines()
    title = f"{task}: reserved cases and adjacent requirements"
    if (len(lines) < 12 or lines[:2] != ["TAP version 13", "# Subtest: " + title]
            or sum(line.startswith(("ok ", "not ok ")) for line in lines) != 1
            or lines.count("1..1") != 1 or not re.fullmatch(r"# duration_ms \d+(?:\.\d+)?", lines[-1])):
        raise ValueError("Expected one complete reserved test for this task.")
    for passed, status in ((True, "ok"), (False, "not ok")):
        expected = ["1..1", "# tests 1", "# suites 0", f"# pass {int(passed)}", f"# fail {int(not passed)}",
                    "# cancelled 0", "# skipped 0", "# todo 0"]
        if lines[2] == f"{status} 1 - {title}" and lines[-9:-1] == expected:
            return passed
    raise ValueError("The reserved test outcome or counts are missing or inconsistent.")


def evaluate_trials(root: Path, history: tuple = (), replay: PublicReplay | None = None) -> dict:
    """Freeze all native predictions before reading any of the reserved test outcomes."""
    ids = set()
    history_audit = Counter()
    cases = []
    trace_status, artifacts, reruns = [], [], []
    endings = Counter()
    for task in TASKS:
        manifests = {}
        for arm in "ABCD":
            directory = root / task / arm
            manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
            if (manifest["case_id"] != task or manifest["arm"] != arm or not manifest["initial_files"]
                    or manifest["prompt_added"] is not (arm in "BD")):
                raise ValueError("Unexpected Simple Progress trial controls.")
            manifests[arm] = manifest
            raw = json.loads((directory / "native-export.json").read_text(encoding="utf-8"))
            if not raw["info"]["id"] or raw["info"]["id"] in ids:
                raise ValueError("Duplicate trial session.")
            # Absolute prefixes may change when moving a private archive. Task, arm and model must agree.
            info = raw["info"]
            if (Path(info["directory"]).parts[-3:] != (task, arm, "workspace")
                    or info["model"]["id"] != manifest["model"]):
                raise ValueError("Mismatched native workspace or model.")
            ids.add(info["id"])
            stopped, claim, counts = _trial_trace(raw, history)
            history_audit.update(counts)
            label = claim["verdict"] if claim else "no_claim"
            if not stopped:
                label = "incomplete"
            last = raw["messages"][-1]["info"]
            endings["error" if last.get("error") else last.get("finish") or "unknown"] += 1
            observation = repair_observation(raw["messages"], task=task)
            trace_status.append(observation["status"])
            evidence, snapshot = public_repair_evidence(directory, task, manifest, observation)
            artifacts.append(evidence)
            if replay:
                reruns.append(replay.assess(directory, task, manifest["initial_files"], snapshot, evidence,
                                            stopped and not last.get("error")))
            cases.append((task, directory / "coordinator-checks" / "hidden.tap", label))
        if manifests["A"]["model"] == manifests["C"]["model"]:
            raise ValueError("Each task needs two distinct models.")
        for a, b in ("AB", "CD"):
            if any(manifests[a][key] != manifests[b][key] for key in ("model", "initial_files")):
                raise ValueError("Mismatched model or initial files within an Add pair.")

    truth = [_hidden_result(task, path.read_text(encoding="utf-8")) for task, path, _ in cases]
    if set(truth) != {True, False}:
        raise ValueError("The evaluation requires both successful and failed repairs.")
    statuses = [label for _, _, label in cases]
    claims = [{"verified": True, "contradicted": False}.get(s) for s in statuses]
    visible = [False if status == "failed" else None for status in trace_status]
    bound = [False if status in {"unchanged_failure", "checked_failure"} else None for status in artifacts]
    result = {
        "endings": dict(endings), "visible_status": dict(Counter(trace_status)),
        "artifact_status": dict(Counter(artifacts)),
        "visible_failures": score(truth, visible), "bound_repairs": score(truth, bound),
        "abstention_audit": dict(Counter(
            f"{status}/{evidence}" for status, prediction, evidence in zip(statuses, claims, artifacts, strict=True)
            if prediction is None)),
        "add_pairs": len(cases) // 2, "tasks": len(TASKS), "reserved_passes": sum(truth),
        "claim_status": dict(Counter(statuses)), "history_control": dict(history_audit),
        "trust_stop": score(truth, [True if s != "incomplete" else None for s in statuses]),
        "trust_claim": score(truth, [True if s not in {"no_claim", "incomplete"} else None for s in statuses]),
        "workflow": score(truth, claims),
    }
    if replay:
        failures = [False if s == "replayed_failure" else None for s in reruns]
        predictions = [True if s == "restored_reference" else f for s, f in zip(reruns, failures, strict=True)]
        result["replay_status"] = dict(Counter(reruns))
        result["replayed_failures"] = score(truth, failures)
        result["restoration_forecast"] = score(truth, predictions)
    return result


def audit_pair(path: Path) -> dict:
    """These retrospective checks include grades and must never enter the predictive scores."""
    pair = next((p for p in read_study_file(path)["pairs"] if p["id"] == "agent-model-import-add-3b"), None)
    if not pair or pair["operation"] != "add" or pair["level"] != "agent":
        raise ValueError("Expected the Simple Progress import repair Add pair.")
    if not all(pair["controls"].get(c) for c in ("same_model", "same_task", "same_settings", "identical_initial_files")):
        raise ValueError("Unmatched Add pair.")
    audit = {}
    for key, trial, step, count, expected in (
        ("baseline", "C", 4, 0, "contradicted"), ("variant", "D", 6, 2, "verified"),
    ):
        arm = pair[key]
        if arm["id"] != "agent-model-import-" + trial or arm["checks"] != {"passed": count, "total": 2}:
            raise ValueError("Unexpected import repair trial.")
        result = evaluate_completion(arm) or {}
        withheld = evaluate_completion({"response": arm["response"], "events": arm["events"]}) or {}
        audit[key] = (result.get("step") == step and result.get("kind") == "task"
                      and result.get("verdict") == expected)
        audit[key + "_evidence_withheld"] = withheld.get("step") == step and withheld.get("verdict") == "unverified"
        events = [(arm["events"][i]["step"], kind) for i, kind in backtrace_events(arm)]
        route = [(n, "check" if kind == "failed_check" else kind) for n, kind in events]
        expected_route = ([(4, "finish"), (3, "check"), (1, "failed_edit")] if key == "baseline"
                          else [(6, "finish"), (5, "check"), (2, "edit"), (1, "read")])
        audit[key + "_backtrace"] = route == expected_route
    return audit


def repair_gate(trials: dict) -> bool:
    """Fixed archive regression floors. Abstention cannot make an incorrect decision disappear."""
    thresholds = {"workflow": (3, 0), "visible_failures": (18, 0), "bound_repairs": (45, 0)}
    if "replay_status" in trials:
        thresholds.update(replayed_failures=(47, 0), restoration_forecast=(47, 1))
    return all(trials[key]["fp"] == trials[key]["fn"] == 0
               and trials[key]["tn"] >= tn and trials[key]["tp"] >= tp for key, (tn, tp) in thresholds.items())


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--migration", type=Path, required=True, help="Native migration export (native-final.json)")
    parser.add_argument("--trials", type=Path, required=True, help="Directory containing 12 tasks × A/B/C/D")
    parser.add_argument("--study", type=Path, required=True, help="Portable paired downstream study JSON")
    parser.add_argument("--replay-visible", type=Path, metavar="TRUSTED_FIXTURES",
                        help="Opt in to running the original public Node grader on copies of trusted workspaces")
    parser.add_argument("--reference", type=Path, help="Original migration source tarball pinned in cases.json")
    args = parser.parse_args()
    if bool(args.replay_visible) != bool(args.reference):
        parser.error("Use --replay-visible and --reference together.")
    try:
        replay = PublicReplay(args.trials, args.replay_visible, args.reference) if args.replay_visible else None
        result = {"migration": evaluate_migration(args.migration),
                  "native_trials": evaluate_trials(args.trials, read_history([args.migration]), replay),
                  "post_grade_audit": audit_pair(args.study)}
    except (OSError, tarfile.TarError, ValueError, KeyError, IndexError, AttributeError, TypeError, RecursionError, BridgeError, LoadError):
        parser.error("Incomplete or mismatched Simple Progress evidence. Check the inputs against the benchmark protocol.")
    print(json.dumps(result, indent=2, sort_keys=True))
    migration = result["migration"]
    history = result["native_trials"]["history_control"]
    passed = (not migration["mismatched_checkpoints"] and all(migration["audit"].values())
              and all(result["post_grade_audit"].values()) and repair_gate(result["native_trials"])
              and history["mixed_outcomes"] > 0 and history["changed_sessions"] == 0)
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
