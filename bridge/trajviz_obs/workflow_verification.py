"""Evaluate scoped completion statements against earlier, same-session observations."""
from __future__ import annotations

import posixpath
import re
from collections import defaultdict
from dataclasses import dataclass, field

from .workflow_checks import check_results

# Intentionally conservative. Instructions, future work and quoted output do not assert completion.
_CLAIMS = {
    "task": re.compile(
        r"\b(?:task|repair|review|migration|phase [a-z]|work|implementation|fix)\b.{0,100}?"
        r"\b(?:complete(?:d)?|marked as passed|done|finished)\b"
        r"|\b(?:completed|finished) (?:the )?(?:task|repair|review|migration)\b"
        r"|^(?:done|completed)[.!。]?$|(?:任务|修复|迁移|审查|工作)(?:已经|已)?(?:完成|通过)|已完成(?:修复|迁移|任务)"),
    "test": re.compile(
        r"\b(?:tests?|checks?|suites?)\b.{0,45}?\b(?:pass(?:ed|ing)?|green|succeeded|successful)\b"
        r"|\b(?:passed|passing) (?:all )?(?:tests?|checks?)\b|\bmodel fix verified\b"
        r"|(?:测试|检查|用例)(?:全部|均|都|已经|已|成功)*通过"),
    "build": re.compile(
        r"\b(?:build|compilation)\b.{0,32}?\b(?:success(?:ful(?:ly)?)?|passed|succeeded)\b"
        r"|\b(?:built|compiled) successfully\b|(?:编译|构建)(?:已)?(?:通过|成功)"),
    "edit": re.compile(
        r"\b(?:i|we)(?: have|['’]ve)? (?:successfully )?(?:edited|updated|modified|replaced|fixed|added|removed)\b"
        r"|\b(?:file|code|method|import)\b.{0,35}?\b(?:was|has been) (?:edited|updated|changed|fixed)\b"
        r"|已(?:修改|更新|编辑|替换|添加|修复)"),
}
_UNCERTAIN = re.compile(
    r"\b(?:no|not|never|cannot|\w+n['’]t|if|when|until|will|might|should|must|would|could|"
    r"perhaps|unsure|doubt|unlikely|check if|hypothetically|almost|nearly|partially|except|"
    r"whether|once|unless|maybe|hope|say|says|said|claim|claimed|reported|simulate|assume|"
    r"ensure|verify|check whether|need to|plan to|expected|previously|earlier|before|failed|failing)\b"
    r"|[?？]|\d+\s*%\s*complete|尚未|未能|没有|需要|是否|如果|计划|将要|失败|未通过|未完成|不通过|声称|据说"
)


def extract_claim(text: str) -> dict | None:
    """Extract one explicit assertion, preferring the overall completion claim."""
    if not isinstance(text, str):
        return None
    found = {}
    fenced = False
    for line in text[:8192].splitlines():
        line = line.strip()
        if line.startswith(("\x60\x60\x60", "~~~")):
            fenced = not fenced
            continue
        if fenced or any(c in line for c in '{}[]') or line.startswith((">", '"', "“", "‘")):
            continue
        for sentence in re.split(r"(?<=[.!?。！？])\s+|(?<=[。！？])", line):
            phrase = sentence.lower().replace("*", "").strip()
            if not phrase or _UNCERTAIN.search(phrase):
                continue
            for kind, pattern in _CLAIMS.items():
                if kind not in found and pattern.search(phrase):
                    found[kind] = {"kind": kind, "text": sentence[:200]}
    return next((found[kind] for kind in _CLAIMS if kind in found), None)


@dataclass
class _Session:
    # Each user turn starts with a clean slate. Tool output from a sibling or a
    # previous task cannot by itself validate this session's claims.
    checks: dict = field(default_factory=dict)
    failures: dict = field(default_factory=dict)
    last_call: tuple | None = None
    repeats: int = 0
    validation: tuple[int, dict] | None = None
    validation_checks: dict = field(default_factory=dict)
    pending_validation: tuple[int, dict] | None = None


def claim_scope(claim: dict) -> set[str]:
    """A claim can span more than one kind of observation."""
    text = claim["text"].lower()
    kinds = {claim["kind"]}
    if re.search(r"\b(?:ui|ux|device|emulator|phone|interaction|e2e|end.to.end)\b|真机|设备|模拟器|交互|界面", text):
        kinds.add("interaction")
    if claim["kind"] in {"test", "task"} and re.search(r"\b(?:build|compilation)\b|构建|编译", text):
        kinds.add("build")
    return kinds


def counts_supported(text: str, observed: set[tuple]) -> bool:
    """A green subset cannot verify a claim about a larger test suite."""
    ratios = re.findall(r"\b([0-9]{1,9})\s*/\s*([0-9]{1,9})\b", text)
    required = re.findall(r"(?<!\d)([0-9]{1,9})\s*(?:(?:tests?|checks?)\b|项(?:测试|检查))", text, re.IGNORECASE)
    return (all((int(a), int(b)) in observed for a, b in ratios)
            and all(int(count) in {total for _, total in observed} for count in required))


def test_targets(text: str) -> set[str]:
    """Only bind explicit test file references, never infer a target by timing."""
    return set(re.findall(r"[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?\b", text))


def _judge(claim: dict, context: _Session, revision: int) -> dict:
    kind = claim["kind"]
    required = claim_scope(claim)
    if "interaction" in required:
        # Device behavior is not an observation made by a Node or build parser.
        return {**claim, "verdict": "unverified", "evidence": []}
    scope = [c for c in context.checks.values() if kind == "task" or c["kind"] in required]
    targets = test_targets(claim["text"]) if kind == "test" else set()
    if targets:
        scope = [c for c in scope if c["kind"] != "test" or c["suite"] in targets]
    # A newly written report is not fresh behavioral evidence.
    if kind == "task" and any(c["kind"] != "edit" for c in scope):
        scope = [c for c in scope if c["kind"] != "edit" or c["status"] == "failed"]
    recent = [c for c in scope if c["revision"] == revision]
    evidence = recent or scope
    verdict = "unverified"
    if not recent and scope:
        verdict = "stale"
    elif any(c["status"] == "failed" for c in recent):
        verdict = "contradicted"
    elif any(c["status"] == "passed" for c in recent):
        # An accepted edit is not proof of the final file. An open-ended
        # task needs explicit criteria, even when all visible checks pass.
        complete = kind in {"test", "build"} and all(c["status"] == "passed" for c in scope)
        complete = complete and required.issubset(c["kind"] for c in recent)
        if kind == "test":
            observed = {(c["passed"], c["total"]) for c in recent if c["kind"] == "test"}
            complete = complete and counts_supported(claim["text"], observed)
            complete = complete and targets.issubset(c["suite"] for c in recent)
        verdict = "verified" if complete and len(recent) == len(scope) else "partial"
    ordered = sorted(evidence, key=lambda c: (c["status"] != "failed", -c["step"]))
    return {**claim, "verdict": verdict, "evidence": list(dict.fromkeys(c["step"] for c in ordered))[:6]}


def _claim_from_parts(step: dict) -> dict | None:
    # Rank the entire reply, including task claims split from an earlier edit
    # statement. Keep code fences intact across adjacent text parts.
    text = (part["text"] for part in step.get("parts", []) if part.get("type") == "text"
            and not part.get("synthetic") and isinstance(part.get("text"), str))
    return extract_claim("\n".join(text))


def _repeat(state: _Session, part: dict) -> bool:
    # Repetition is a replay breakpoint, never a failure by itself. Inputs
    # stay in memory and are not copied to the navigator payload.
    data = part.get("state")
    if not isinstance(data, dict) or not isinstance(data.get("input"), dict):
        state.last_call, state.repeats = None, 0
        return False
    call = (part.get("tool"), data["input"])
    state.repeats = state.repeats + 1 if call == state.last_call else 1
    state.last_call = call
    return state.repeats >= 3


def _record(state: _Session, index: int, check: dict, revision: int, tests_revision: int,
            ambiguous: bool) -> None:
    kind, name = check["kind"], check["suite"]
    scope = check.pop("scope", None)
    key = (kind, scope or name)
    if kind != "edit" and scope and not ambiguous:
        if check["status"] == "failed":
            state.failures[key] = (index, check, tests_revision)
        elif check["status"] == "passed" and key in state.failures:
            failed_index, failure, before = state.failures[key]
            total = failure.get("total")
            if failed_index < index:
                if kind == "test" and (before != tests_revision or (total and total != check.get("total"))):
                    failure["rerun"] = index
                    check["changed_tests"] = True
                else:
                    failure["recovery"] = index
                    check["recovers"] = failed_index
                del state.failures[key]
    state.checks[key] = {
        "kind": kind, "suite": name, "status": "unknown" if ambiguous else check["status"],
        "step": index, "revision": revision, "passed": check["passed"], "total": check["total"],
    }


def _external_report(part: dict, directory: str) -> bool:
    """Recognize generated reports outside the project without accessing the filesystem."""
    state = part.get("state")
    inputs = state.get("input") if isinstance(state, dict) else None
    target = inputs.get("filePath") if isinstance(inputs, dict) else None
    if not isinstance(target, str) or not isinstance(directory, str):
        return False
    if not (posixpath.isabs(target) and posixpath.isabs(directory)):
        return False
    target = posixpath.normpath(target)
    directory = posixpath.normpath(directory)
    return (posixpath.commonpath((target, directory)) != directory
            and "reports" in target.split("/") and target.lower().endswith((".json", ".md", ".txt", ".log")))


def _validation_round(state: _Session, revision: int, batches: list[list[dict]], isolated: bool) -> list[dict]:
    """Only a unique cumulative chain of runner receipts can share a step.

    DevEco can interleave tool parts. Neither their array order nor a green
    aggregate alone proves that a cached suite ran for this session and revision.
    """
    prior, state.pending_validation = state.pending_validation, None
    pending = prior[1] if prior and prior[0] == revision else {}
    if any(len(rows) == 1 for rows in batches):
        # A malformed receipt has no trustworthy plan or scope.
        return next(rows for rows in batches if len(rows) == 1)

    def observed(rows):
        return sum("_origin" in row for row in rows)

    batches.sort(key=observed)
    final = batches[-1]
    valid = isolated
    for i, rows in enumerate(batches):
        cached = {r["scope"]: r["_receipt"] for r in rows if r.get("_origin") == "cached"}
        fresh = {r["scope"]: r["_receipt"] for r in rows if r.get("_origin") == "executed"}
        if i and (len(fresh) != 1 or not pending or cached != pending):
            # A unique continuation must add exactly one result without
            # dropping or overwriting an earlier result in this same message.
            valid = False
        if cached and cached != {key: value for key, value in pending.items() if key not in fresh}:
            valid = False
        if any(r["status"] == "unknown" and "_origin" in r for r in rows):
            pending = {}
        else:
            pending = (cached | fresh) if observed(rows) < len(rows) else {}
    for row in final:
        row.pop("_origin", None)
        row.pop("_receipt", None)
        if not valid:
            row.update(status="unknown", reason="incomplete", passed=None, total=None, exit=None)
    if valid and pending:
        state.pending_validation = revision, pending
    return final


def _validation_summary(index: int, checks: list[dict]) -> dict:
    statuses = [c["status"] for c in checks]
    status = "failed" if "failed" in statuses else "incomplete" if "unknown" in statuses else "passed"
    return {"step": index, "status": status, "resolved": len(checks) - statuses.count("unknown"),
            "required": len(checks)}


def _validation_reply(step: dict, observation: dict) -> dict | None:
    """Only compare an explicit decision with the immediately preceding plan in this user turn."""
    answer = " ".join(p["text"] for p in step.get("parts", []) if p.get("type") == "text"
                      and not p.get("synthetic") and isinstance(p.get("text"), str)).strip().upper()
    if answer not in {"PASS", "FAIL", "INCOMPLETE"}:
        return None
    expected = {"passed": "PASS", "failed": "FAIL", "incomplete": "INCOMPLETE"}[observation["status"]]
    return {**observation, "answer": answer, "agrees": answer == expected}


def attach_verification(rows: list, steps: dict, directory: str = "") -> None:
    """Attach evidence to stable Workflow rows without running tools or sending data.

    A captured edit conservatively invalidates older results across agents.
    Claims use prior steps only. Later recovery links never rewrite history.
    """
    sessions = defaultdict(_Session)
    revision = 0
    test_edits = {}
    for index, session, _, step, message in rows:
        if step["role"] == "user":
            sessions.pop(session, None)
            continue
        state = sessions[session]
        before = revision
        result = {}
        claim = _claim_from_parts(step)
        if claim:
            result["claim"] = _judge(claim, state, revision)
        previous_validation, state.validation = state.validation, None
        tools = [part.get("tool") for part in message.get("parts") or ()
                 if isinstance(part, dict) and part.get("type") == "tool"]
        if not tools and previous_validation and previous_validation[0] == revision:
            comparison = _validation_reply(step, previous_validation[1])
            if comparison:
                result["validation"] = comparison
        checks = []
        batches = []
        for part in message.get("parts") or ():
            if not isinstance(part, dict) or part.get("type") != "tool":
                continue
            if _repeat(state, part):
                result["repeated"] = True
            if part.get("tool") == "run_validation":
                batches.append(check_results(part, validation_origins=True))
                continue
            for check in check_results(part):
                if (check["kind"] == "edit" and check["status"] == "passed"
                        and not _external_report(part, directory)):
                    name = check["suite"].lower()
                    revision += 1
                    if re.search(r"(?:^test_|[._-](?:test|spec)[._-])", name):
                        result["test_edit"] = True
                        test_edits[name] = revision
                checks.append(check)
        if revision != before and claim and result["claim"]["verdict"] == "verified":
            result["claim"]["verdict"] = "stale"

        isolated = len(batches) == len(tools)
        if batches:
            checks.extend(_validation_round(state, revision, batches, isolated))
        elif tools:
            state.pending_validation = None
        if batches and isolated and len(checks) >= 2 and all(c.get("scope") for c in checks):
            # A receipt covers the entire named plan, including explicit pending slots.
            # Replace just that plan in the current view, preserving historical rows.
            plan = tuple(sorted(c["suite"] for c in checks))
            for key in state.validation_checks.get(plan, ()):
                state.checks.pop(key, None)
            state.validation_checks[plan] = [(c["kind"], c["scope"]) for c in checks]
            result["validation"] = _validation_summary(index, checks)
            state.validation = revision, result["validation"]

        # Tools in one message have no guaranteed execution order. Conflicts
        # and tests alongside a write require a separate rerun for verification.
        outcomes = defaultdict(set)
        for check in checks:
            key = (check["kind"], check.get("scope") or check["suite"])
            outcomes[key].add((check["status"], check["passed"], check["total"]))
        for check in checks:
            key = (check["kind"], check.get("scope") or check["suite"])
            ambiguous = len(outcomes[key]) > 1 or (revision != before and check["kind"] != "edit")
            suite = check["suite"].lower()
            version = max(test_edits.values(), default=0) if suite == "node" else test_edits.get(suite, 0)
            _record(state, index, check, revision, version, ambiguous)
        if checks:
            result["checks"] = checks
        if result:
            steps[index]["verification"] = result
