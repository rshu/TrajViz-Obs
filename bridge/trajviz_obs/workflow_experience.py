"""Opt-in retrieval of earlier DevEco checks. History never supplies a verdict."""
from __future__ import annotations

import json
import re
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

from .deveco import _dict, _number, is_native
from .errors import BridgeError
from .workflow_navigation_model import workflow_navigation_data
from .workflow_verification import claim_scope, test_targets

_MAX_FILES = 16
_MAX_BYTES = 64 * 1024 * 1024
_GENERIC = {"Node", "experiment_check", "DevEco CLI", ""}
_FIELDS = ("kind", "status", "passed", "total", "exit", "changed_tests")


@dataclass(frozen=True)
class PriorRun:
    number: int
    sessions: frozenset[str]
    end: float
    observations: tuple[dict, ...]


def _bounds(run, *, live=False):
    """Require a usable clock for every recorded message, including child sessions."""
    timestamps = []
    for message in run.raw["messages"]:
        info = _dict(message.get("info"))
        clock = _dict(info.get("time"))
        start = clock.get("created")
        end = clock.get("completed", start if live or info.get("role") == "user" else None)
        if not _number(start) or not _number(end) or not 0 < start <= end:
            return None
        timestamps.extend((start, end))
    if timestamps:
        return min(timestamps), max(timestamps)
    return None


def _turns(data):
    """Group file hints by actual session and user turn. Never cross a delegation."""
    edits = defaultdict(set)
    for index in sorted(data["steps"].keys() | data["user_steps"].keys()):
        if index in data["user_steps"]:
            edits.pop(data["user_steps"][index]["session"], None)
            continue
        step = data["steps"][index]
        record = step.get("verification", {})
        files = edits[step["session"]]
        yield index, record, files
        for check in record.get("checks", ()):
            if check["kind"] == "edit" and check["suite"] and len(files) < 32:
                files.add(check["suite"])


def _facts(check):
    return {key: check[key] for key in _FIELDS if check.get(key) is not None
            and (key != "exit" or -65535 <= check[key] <= 65535)}


def _prior(run, number):
    data = workflow_navigation_data(run)
    if not data or not (bounds := _bounds(run)):
        raise ValueError("Expected a dated DevEco history")
    observations = {}
    for index, record, files in _turns(data):
        for check in record.get("checks", ()):
            if check["kind"] == "edit" or check["status"] not in ("failed", "passed"):
                continue
            suite = check["suite"] if check["suite"] not in _GENERIC else ""
            # Repeated calls do not give one outcome more weight.
            key = (suite, frozenset(files), check["kind"], check["status"])
            observations[key] = dict(_facts(check), step=index, suite=suite, files=key[1])
    return PriorRun(number, frozenset(data["sessions"]), bounds[1], tuple(observations.values()))


def read_history(paths: list[Path]) -> tuple[PriorRun, ...]:
    """Only open the files the operator selected. Keep no transcript, commands, or paths."""
    from agent_trajviz import LoadError

    from .compat import load_run

    if len(paths) > _MAX_FILES:
        raise BridgeError("invalid_history", f"Select at most {_MAX_FILES} earlier runs.")
    result = []
    total = 0
    for number, path in enumerate(paths, 1):
        try:
            path = path.expanduser()
            total += path.stat().st_size
            if not path.is_file() or path.suffix.lower() != ".json" or total > _MAX_BYTES:
                raise ValueError()
            if not is_native(json.loads(path.read_bytes())):
                raise ValueError()
            prior = _prior(load_run(str(path)), number)
        except (LoadError, BridgeError, OSError, ValueError, RecursionError):
            raise BridgeError("invalid_history", f"History input {number} must be a completed DevEco JSON trace "
                              "with message timestamps. Combined size limit is 64 MiB.") from None
        if all(prior.sessions.isdisjoint(other.sessions) for other in result):
            result.append(prior)
    return tuple(result)


def _matches(eligible, files, suites, kinds):
    ranked = []
    for prior in eligible:
        for row in prior.observations:
            if row["kind"] not in kinds:
                continue
            suite = row["suite"] in suites
            file = bool(files.intersection(row["files"]))
            if not suite and (not file or (suites and row["kind"] == "test")):
                continue
            match = "suite" if suite else "file"
            name = row["suite"] if suite else min(files.intersection(row["files"]))
            record = dict(_facts(row), run=prior.number, step=row["step"], match=match, name=name)
            ranked.append(((suite, file, prior.end, row["step"]), record))
    # Keep a counterexample when available and cap the number of examples.
    ranked.sort(key=lambda item: item[0], reverse=True)
    best = {}
    for _, row in ranked:
        best.setdefault((row["kind"], row["status"]), row)
    return list(best.values())[:4]


def prepare_reviews(run, data: dict, history: tuple[PriorRun, ...]) -> dict:
    """Create bounded server-side briefs. Model input excludes all free-form trace strings."""
    eligible = []
    if history and (bounds := _bounds(run, live=True)):
        eligible = [h for h in history if h.end < bounds[0] and h.sessions.isdisjoint(data["sessions"])]
    briefs = {}
    for index, record, files in _turns(data):
        claim = record.get("claim")
        if not claim:
            continue
        scope = claim_scope(claim)
        kinds = {"test", "build"} if claim["kind"] == "task" else scope
        named = test_targets(claim["text"])
        suites = set(named)
        observed = []
        for target in claim["evidence"]:
            for check in data["steps"][target]["verification"]["checks"]:
                if claim["kind"] != "task" and check["kind"] not in scope:
                    continue
                if check["kind"] == "test" and named and check["suite"] not in named:
                    continue
                if check["kind"] == "test" and check["suite"] not in _GENERIC:
                    suites.add(check["suite"])
                observed.append(dict(_facts(check), step=target))
        examples = _matches(eligible, files, suites, kinds)
        if history:
            record["history"] = examples
        # The local card can identify the matching file. No filename, text
        # excerpt, tool input, or task identifier belongs in the model brief.
        hints = [{k: v for k, v in example.items() if k not in {"name", "step", "run"}} for example in examples]
        briefs[index] = {"scope": sorted(scope), "verdict": claim["verdict"],
                         "observations": observed[:12], "history": hints}
        scenarios = re.search(r"(?<!\d)([0-9]{1,4})\s*(?:scenarios?\b|个?场景)", claim["text"], re.IGNORECASE)
        if scenarios:
            briefs[index]["scenarios"] = int(scenarios[1])
    return briefs
