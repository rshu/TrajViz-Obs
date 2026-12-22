"""Read observed DevEco tool results, without replaying commands or trusting assistant text."""

from __future__ import annotations

import hashlib
import json
import posixpath
import re
import shlex

from .deveco import _dict

_STAT = re.compile(r"(?:ℹ|#)\s+(tests|pass|fail|cancelled|skipped|todo)\s+([0-9]{1,9})")
_EXIT = re.compile(r"^EXIT[=:]([0-9]{1,5})\s*$", re.MULTILINE)
_ANSI = re.compile(r"\x1b\[[0-9;]*m")
_MAX_OUTPUT = 512 * 1024


def _name(path: object) -> str:
    name = path.replace("\\", "/").rsplit("/", 1)[-1] if isinstance(path, str) else ""
    return name if re.fullmatch(r"[\w-][\w .-]{0,79}", name) else ""


def _scope(*values) -> str:
    # Private matching key. Never put working directories or command lines into the navigator.
    return hashlib.sha256(json.dumps(values, ensure_ascii=True).encode()).hexdigest()


def _result(kind, suite, status="unknown", reason="incomplete", *, passed=None, total=None, scope=None):
    row = {"kind": kind, "suite": suite, "status": status, "reason": reason,
           "passed": passed, "total": total, "exit": None}
    if scope:
        row["scope"] = scope
    return row


def _summaries(output: str) -> list[dict]:
    """Node's default and TAP reporters. A tail may omit the leading tests count."""
    groups = []
    for line in output.splitlines():
        match = _STAT.fullmatch(line.strip())
        if match:
            key, count = match.groups()
            if not groups or key == "tests" or key in groups[-1]:
                groups.append({})
                if len(groups) > 16:
                    return []
            groups[-1][key] = int(count)
    return groups


def _test(suite, scope, counts, inner_exit=None):
    total, passed, failed = (counts.get(k) for k in ("tests", "pass", "fail"))
    if any(type(v) is not int or not 0 <= v < 10**9 for v in counts.values()):
        return _result("test", suite, scope=scope)
    status, reason = "unknown", "incomplete"
    if total is not None and (passed or 0) + (failed or 0) > total:
        return _result("test", suite, scope=scope)
    if failed:
        status, reason = "failed", "test_counts"
    elif inner_exit:
        status, reason = "failed", "test_exit"
    elif total and passed == total and failed == 0 and not any(
        counts.get(k) for k in ("cancelled", "skipped", "todo")
    ):
        status, reason = "passed", "test_counts"
    return _result("test", suite, status, reason, passed=passed, total=total, scope=scope)


def _node_process(node: dict):
    suite = "experiment_check"
    text = node.get("stdout")
    groups = _summaries(text) if isinstance(text, str) else []
    code = node.get("exit_code")
    if len(groups) == 1 and type(code) is int and not node.get("timeout"):
        return _test(suite, _scope(suite, "node"), groups[0], code)
    return _result("test", suite)


def _experiment(output: str) -> list[dict]:
    # Only parse the tool's result. The agent can send fabricated counts in the input.
    try:
        data = _dict(json.loads(output))
    except (ValueError, RecursionError):
        data = {}
    suite = "experiment_check"
    unknown = _result("test", suite)
    if "stdout" in data and "source_unchanged" not in data:
        return [_node_process(data)]
    if data.get("source_unchanged") is not True or data.get("timeout"):
        return [unknown]
    if data.get("observed") is True:
        row = _test(suite, _scope(suite, "visible"), _dict(data.get("counts")))
        if data.get("passed") is not (row["status"] == "passed") or (data.get("passed") and data.get("failures")):
            return [unknown]
        return [row]
    # Some earlier harnesses returned the visible Node process and SDK build separately.
    node, sdk = _dict(data.get("node")), _dict(data.get("sdk"))
    if not node or not sdk:
        return [unknown]
    build = _result("build", suite, scope=_scope(suite, "sdk"))
    code = sdk.get("exit_code")
    if type(code) is int and sdk.get("passed") is (code == 0) and not sdk.get("timeout"):
        build.update(status="passed" if code == 0 else "failed", reason="build_result")
    return [_node_process(node), build]


def _unique_fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate validation field")
    return obj


def _validation(output: str, *, origins: bool = False) -> list[dict]:
    """Project a complete runner receipt. A partial check cannot verify an entire plan."""
    unknown = [_result("test", "run_validation")]
    try:
        data = _dict(json.loads(output, object_pairs_hook=_unique_fields))
    except (ValueError, RecursionError):
        return unknown
    if (set(data) != {"schema", "revision", "policy", "status", "suites", "remaining", "required", "executed"}
            or data["schema"] != "trajviz.validation.v1" or data["policy"] not in ("single", "all")
            or not isinstance(data["revision"], str) or not re.fullmatch("[0-9a-f]{64}", data["revision"])):
        return unknown

    required, suites, remaining, executed = (data[k] for k in ("required", "suites", "remaining", "executed"))
    if (not all(isinstance(group, list) and len(group) <= 8 for group in (required, suites, remaining, executed))
            or len(required) < 2 or not suites):
        return unknown
    names = [_dict(s).get("name") for s in suites]
    for group in (required, names + remaining, executed):
        if (not all(isinstance(n, str) and re.fullmatch("[A-Za-z][A-Za-z0-9_-]{0,47}", n) for n in group)
                or len(set(group)) != len(group)):
            return unknown
    if (set(required) != set(names + remaining) or not set(executed).issubset(names)
            or (data["policy"] == "single" and len(executed) != 1)
            or (data["policy"] == "all" and (remaining or set(executed) != set(names)))):
        return unknown

    def scope(name):
        return _scope("run_validation", data["revision"], sorted(required), name)

    rows = []
    for suite in suites:
        if (set(suite) != {"name", "status", "passed", "total", "failed", "exit", "duration_ms", "reason"}
                or not isinstance(suite["reason"], str)
                or any(type(suite[k]) is not int or not 0 <= suite[k] < 10**9
                       for k in ("passed", "total", "failed", "duration_ms"))):
            return unknown
        name, passed, total, failed, code = (suite[k] for k in ("name", "passed", "total", "failed", "exit"))
        if suite["status"] == "incomplete":
            if passed or total or failed or code is not None:
                return unknown
            rows.append(_result("test", name, scope=scope(name)))
            continue
        expected = "failed" if failed else "passed"
        if (not 1 <= total <= 10_000 or passed + failed != total or suite["status"] != expected or suite["reason"] != "test_counts"
                or type(code) is not int or code != int(bool(failed))):
            return unknown
        row = _result("test", name, expected, "test_counts", passed=passed, total=total, scope=scope(name))
        row["exit"] = code
        rows.append(row)

    # Explicit placeholders replace prior observations for every still-required suite.
    rows.extend(_result("test", name, scope=scope(name)) for name in remaining)
    statuses = {row["status"] for row in rows}
    overall = "failed" if "failed" in statuses else "incomplete" if "unknown" in statuses else "passed"
    if data["status"] != overall:
        return unknown
    if origins:
        # Only the session-aware verifier may corroborate a cached row. Private
        # fingerprints bind the source, plan and entire original suite receipt.
        for row, suite in zip(rows[:len(suites)], suites, strict=True):
            row["_origin"] = "executed" if row["suite"] in executed else "cached"
            row["_receipt"] = _scope(row["scope"], sorted(suite.items()))
    return rows


def _segments(command):
    """Lex bounded command strings without scripts, substitutions or concurrent output."""
    if (not isinstance(command, str) or len(command) > 8192 or
            not ("--test" in command or "devecocli" in command) or
            any(marker in command for marker in ("<", "$(", "`", "\n", "#", "||"))):
        return []
    lexer = shlex.shlex(command.replace("2>&1", " "), posix=True, punctuation_chars=";&|")
    lexer.whitespace_split = True
    groups = [("", [])]
    try:
        for token in lexer:
            if token in {";", "&&", "|"}:
                groups.append((token, []))
            elif token and not token.strip(";&|"):
                return []  # Concurrent output cannot be mapped to invocations.
            else:
                groups[-1][1].append(token)
    except ValueError:
        return []

    return groups


def _log_filter(name, args, operator, log):
    # Accept a pipe or the runner's own redirected log, never a pre-existing file.
    if operator != "|":
        if not log or not args or args[-1] != log:
            return False
        args = args[:-1]
    if name == "tail":
        return not args or bool(re.fullmatch(r"-(?:n ?)?[0-9]+", " ".join(args)))
    return len([a for a in args if not a.startswith("-")]) == 1


def _commands(command):
    """Recognize a narrow set of runner commands and log filters in actual command position."""
    checks = []
    cwd = ""
    log = None
    for operator, words in _segments(command):
        if not words:
            continue
        env = []
        while words and re.match(r"^[A-Za-z_]\w*=", words[0]):
            env.append(words.pop(0))
        if not words:
            continue
        name = posixpath.basename(words[0])
        args = words[1:]
        if name == "cd" and len(args) == 1:
            cwd = posixpath.normpath(posixpath.join(cwd, args[0]))
            log = None
            continue
        if name == "npx" and args:
            if args[0] in ("-y", "--yes"):
                args = args[1:]
            if args:
                name, args = args[0], args[1:]
        if name == "node" and args[:1] == ["--test"]:
            kind, label = "test", "Node"
        elif name == "devecocli" and args[:1] == ["build"]:
            if "--help" in args or "-h" in args or "clean" in args:
                continue
            kind, label = "build", "DevEco CLI"
        elif name in {"grep", "tail"}:
            if not _log_filter(name, args, operator, log):
                return []
            continue
        elif name in {"tee", "date", "ls", "mkdir"} or (name == "git" and args[:1] == ["status"]) or (
            name == "node" and args == ["--version"]
        ) or (name == "echo" and args in (["---"], ["EXIT=$?"], ["EXIT:$?"], ["CLEAN_EXIT=$?"])):
            continue
        else:
            return []
        log = None
        if ">" in args:
            redirect = args.index(">")
            if redirect + 2 != len(args):
                return []
            log = args[redirect + 1]
            args = args[:redirect]
        targets = [a for a in args[1:] if not a.startswith("-")]
        if kind == "test" and len(targets) == 1 and re.search(r"\.[cm]?[jt]sx?$", targets[0]):
            label = _name(targets[0]) or label
        checks.append((kind, label, _scope(words[0], env, cwd, args)))
    return checks if len(checks) <= 16 else []


def _shell(command, output):
    checks = _commands(command)
    if not checks:
        return []
    text = _ANSI.sub("", output)
    exits = _EXIT.findall(text)
    inner_exit = int(exits[0]) if len(exits) == len(checks) == 1 else None
    ambiguous_exit = bool(exits) and inner_exit is None
    if not ambiguous_exit and all(kind == "test" for kind, _, _ in checks):
        summaries = _summaries(text) or [{}]
        if len(summaries) == len(checks):
            # Only associate results in order if there is one summary per invocation.
            return [_test(suite, scope, counts, inner_exit)
                    for (_, suite, scope), counts in zip(checks, summaries, strict=True)]
    if len(checks) == 1 and checks[0][0] == "build":
        _, suite, scope = checks[0]
        if inner_exit or re.search(r"^(?:> hvigor )?BUILD FAILED\b", text, re.IGNORECASE | re.MULTILINE):
            return [_result("build", suite, "failed", "build_result", scope=scope)]
        if len(exits) <= 1 and re.search(
            r"^(?:Build completed successfully|> hvigor BUILD SUCCESSFUL(?: in .*)?)\s*$", text, re.MULTILINE
        ):
            return [_result("build", suite, "passed", "build_result", scope=scope)]
    return [_result(kind, suite, scope=scope) for kind, suite, scope in checks]


def check_results(part: dict, *, validation_origins: bool = False) -> list[dict]:
    """Project one raw tool part. A successful edit records activity only, never task completion."""
    if _dict(part).get("type") != "tool":
        return []
    tool, state = part.get("tool"), _dict(part.get("state"))
    inputs, metadata = _dict(state.get("input")), _dict(state.get("metadata"))
    status = state.get("status")
    if tool in ("edit", "write", "experiment_edit"):
        path = inputs.get("filePath")
        target = _name(path)
        scope = _scope("edit", path) if isinstance(path, str) and path else None
        if status == "error":
            return [_result("edit", target, "failed", "tool_error", scope=scope)]
        if status == "completed":
            return [_result("edit", target, "passed", "edit_recorded", scope=scope)]
        return []
    if tool not in ("bash", "shell", "experiment_check", "run_validation"):
        return []
    output = state.get("output")
    if not isinstance(output, str) or len(output) > _MAX_OUTPUT or metadata.get("truncated"):
        output = ""
    code = metadata.get("exit")
    completed = status == "completed" and (code is None or (type(code) is int and code == 0))
    if tool == "run_validation":
        return _validation(output, origins=validation_origins) if completed else [_result("test", "run_validation")]
    rows = _experiment(output) if tool == "experiment_check" else _shell(inputs.get("command"), output)
    for row in rows:
        row["exit"] = code if type(code) is int else None
        # A failed wrapper does not identify the individual failing command.
        if not completed and row["status"] != "failed":
            row.update(status="unknown", reason="incomplete")
    return rows
