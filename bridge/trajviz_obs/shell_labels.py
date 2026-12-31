"""Interpret compound shell commands without rewriting the recorded invocation."""

from __future__ import annotations

import functools
import re

from .errors import BridgeError


def completed_directory_smoke_run(call: dict) -> bool:
    """Recognize a successful `cd DIR && python3 check.py` without guessing at shell control flow."""
    from agent_trajviz.insight import shell_cmd
    from agent_trajviz.insight.tool_failure import tool_call_failed
    from agent_trajviz.tool_vocab import BASH_TOOL_NAMES

    if (call.get("tool_name") not in BASH_TOOL_NAMES or call.get("status") not in {"success", "completed"}
            or tool_call_failed(call)):
        return False
    args = call.get("input")
    command = args.get("command") if isinstance(args, dict) else None
    if not isinstance(command, str) or len(command) > 8192 or not command.lstrip().startswith("cd"):
        return False
    # Lex each side independently. Quoted operators yield unbalanced quotes;
    # comments, redirection, pipelines and additional commands are ambiguous.
    before, operator, after = command.partition("&&")
    if not operator or any(c in before or c in after for c in "#;&|()<>$`\r\n"):
        return False
    change = shell_cmd._shell_tokens(before)
    if change[:-1] not in (["cd"], ["cd", "--"]):
        return False
    run = shell_cmd._shell_tokens(after)
    if not run or not shell_cmd._PYTHON_INTERPRETER_RE.fullmatch(run[0]):
        return False
    # Only skip known flag-only options. In particular, -cCODE, -mMODULE,
    # help and version probes need not execute a following script.
    for arg in run[1:]:
        if arg in {"-B", "-E", "-I", "-O", "-OO", "-s", "-S", "-u"}:
            continue
        return not arg.startswith("-") and arg.lower().endswith(".py")
    return False


def _compound(command: str, nesting: int = 0) -> bool:
    from agent_trajviz.insight import shell_cmd

    if nesting >= 4:
        return True
    segments = shell_cmd._shell_segments(command)
    if len(segments) != 1:
        return True  # Multiple commands, or quoting the lexer cannot safely resolve.
    return _compound_segment(segments[0], nesting)


def _compound_segment(tokens: list[str], nesting: int) -> bool:
    from agent_trajviz.insight import shell_cmd

    index = 0
    for _ in range(12):
        while index < len(tokens) and shell_cmd._is_shell_assignment(tokens[index]):
            index += 1
        if index >= len(tokens):
            return False
        name = shell_cmd._shell_name(tokens[index])
        if name in {"command", "env", "sudo", "time", "nice", "nohup", "xargs"}:
            index = shell_cmd._skip_wrapper_options(tokens, index + 1, name)
            continue
        if name == "timeout" and not shell_cmd._is_windows_timeout_invocation(tokens, index):
            index = shell_cmd._skip_wrapper_options(tokens, index + 1, name) + 1
            continue
        if name == "busybox":
            index += 1
            continue
        if name in {"bash", "dash", "ksh", "sh", "zsh"}:
            index += 1
            while index < len(tokens) and tokens[index].startswith("-"):
                option = tokens[index]
                if option == "--":
                    return False  # Following words name a script, not shell options.
                if option.startswith("--"):
                    index += 2 if option in {"--rcfile", "--init-file"} else 1
                    continue
                if "c" in option[1:] and index + 1 < len(tokens):
                    return _compound(tokens[index + 1], nesting + 1)
                index += 1
            return False
        if name in {"cmd", "cmd.exe"}:
            body = shell_cmd._cmd_script_tokens(tokens, index)
            return (_compound(body[0], nesting + 1) if len(body) == 1 else
                    _compound_segment(body, nesting + 1) if body and nesting < 3 else bool(body))
        if name in shell_cmd._PS_INTERPRETERS:
            payload = shell_cmd._powershell_payload(tokens, index, nesting)
            if payload is not None and payload[0] == "command":
                body = payload[1]
                return (_compound(body, nesting + 1) if isinstance(body, str) else
                        _compound_segment(body, nesting + 1) if nesting < 3 else True)
        return False
    return True


def install() -> None:
    """Keep shell parsing and display labels consistent across charts and diagnostics.

    Canonical calls, commands, outcomes and source bytes stay unchanged. The
    failed shell invocation is known; its failing inner command is not.
    """
    from agent_trajviz.insight import chart_data, diagnostics, shell_cmd
    from agent_trajviz.insight.tool_failure import tool_call_failed
    from agent_trajviz.tool_vocab import BASH_TOOL_NAMES

    original = shell_cmd.tool_chart_name
    if getattr(original, "_trajviz_obs_compound_failures", False):
        return
    if any(module.tool_chart_name is not original for module in (chart_data, diagnostics)):
        raise BridgeError("unsupported_trajviz", "TrajViz shell display labels changed; update the plugin.")

    # shlex builds long words one character at a time. For plain commands
    # its only boundaries are spaces, tabs, CR and runs of shell punctuation.
    # Keep the native lexer for all quoting, escapes and Windows paths.
    native_tokens = shell_cmd._shell_tokens
    punctuation = re.escape(shell_cmd._SHELL_PUNCTUATION)
    plain_tokens = re.compile(rf"[{punctuation}]+|[^ \t\r{punctuation}]+")

    @functools.wraps(native_tokens)
    def tokens(command: str) -> list[str]:
        if len(command) < 8192 or "'" in command or '"' in command or "\\" in command:
            return native_tokens(command)
        return plain_tokens.findall(command)

    shell_cmd._shell_tokens = diagnostics._shell_tokens = tokens

    @functools.wraps(original)
    def label(call):
        name = call.get("tool_name")
        if name in BASH_TOOL_NAMES and tool_call_failed(call):
            inputs = call.get("input")
            command = inputs.get("command") if isinstance(inputs, dict) else None
            if not isinstance(command, str) or not command.strip():
                command = call.get("title")
            if isinstance(command, str) and command.strip() and _compound(command):
                return name
        return original(call)

    label._trajviz_obs_compound_failures = True
    for module in (shell_cmd, chart_data, diagnostics):
        module.tool_chart_name = label
