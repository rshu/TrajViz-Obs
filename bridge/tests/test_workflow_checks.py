"""Synthetic DevEco records mirroring positive, negative and incomplete runner evidence."""

import json

import pytest

from trajviz_obs.workflow_checks import check_results


def _part(command, output, *, tool="bash", status="completed", code=0, truncated=False):
    return {"type": "tool", "tool": tool, "state": {
        "input": {"command": command}, "status": status, "output": output,
        "metadata": {"exit": code, "truncated": truncated},
    }}


PASS = "ℹ tests 4\nℹ suites 0\nℹ pass 4\nℹ fail 0\n"
FAIL = "ℹ tests 4\nℹ suites 0\nℹ pass 3\nℹ fail 1\n"


def test_masked_failure_and_recovery_preserve_suite_scope_without_private_paths():
    command = "cd /private/source && node --test tests/timer.test.mjs 2>&1 | tail -40"
    failed, = check_results(_part("node --version; " + command, FAIL))
    passed, = check_results(_part(command.replace("-40", "-12"), PASS))
    other, = check_results(_part(command.replace("/private/source", "/another"), PASS))
    sibling, = check_results(_part(command.replace("tests/", "different/"), PASS))
    assert (failed["kind"], failed["suite"], failed["exit"]) == ("test", "timer.test.mjs", 0)
    assert (failed["status"], failed["passed"], failed["total"]) == ("failed", 3, 4)
    assert (passed["status"], passed["passed"], passed["total"]) == ("passed", 4, 4)
    assert failed["scope"] == passed["scope"]
    assert len({other["scope"], sibling["scope"], passed["scope"]}) == 3
    assert "/private" not in json.dumps(failed)


def test_redirected_suite_and_inner_exit_survive_zero_wrapper():
    command = 'node --test fixture.ts > run.log 2>&1; echo "EXIT=$?" | tee result.exit; tail -12 run.log'
    row, = check_results(_part(command, "EXIT=1\nℹ pass 3\nℹ fail 1\n"))
    assert (row["status"], row["exit"], row["passed"], row["total"]) == ("failed", 0, 3, None)
    row, = check_results(_part(command, "EXIT=1\n" + PASS))
    assert (row["status"], row["reason"]) == ("failed", "test_exit")
    row, = check_results(_part(command, "EXIT=0\n" + PASS))
    assert row["status"] == "passed"


def test_multiple_suites_separate_only_with_unambiguous_counts():
    command = 'node --test a.ts | tail -8; cd ./b && node --test b.mjs | grep -E "^ℹ (tests|pass|fail)"'
    rows = check_results(_part(command, PASS + FAIL))
    assert [(r["suite"], r["status"]) for r in rows] == [("a.ts", "passed"), ("b.mjs", "failed")]
    for output in (PASS, FAIL, PASS + PASS + FAIL, "EXIT=1\n" + PASS + PASS):
        assert [r["status"] for r in check_results(_part(command, output))] == ["unknown", "unknown"]


@pytest.mark.parametrize("command", [
    'git commit -m "node --test tests/app.ts"',
    'echo "node --test fake.mjs"',
    'echo "node --test fake.mjs; devecocli build"',
    "git show HEAD:file; node --test app.ts",
    "cat source.ts",
    "cat <<EOF\nnode --test app.ts\nEOF",
    "node --test app.ts; tail -8 old.log",
    "node --test app.ts > new.log; tail -8 old.log",
    "node --test app.ts > new.log; tail -8 old.log new.log",
    "node --test app.ts > new.log; cd another; tail -8 new.log",
    "node --test app.ts | tail -8 old.log",
    "node --test app.ts; grep -E pass old.log",
    "node --test app.ts || echo 'all passed'",
    "node --test app.ts & node --test b.ts",
    "node --test app.ts; echo 'ℹ tests 4'",
    "node -e 'console.log(\"node --test\")'",
    "devecocli build --help",
    "devecocli build clean",
    "node --test 'oops",
    None,
])
def test_unrelated_shell_text_never_counts_as_verification(command):
    assert not check_results(_part(command, PASS + "Build completed successfully"))


@pytest.mark.parametrize(("output", "options"), [
    ("all tests passed", {}), ("EXIT=0", {}), ("", {}), ("ℹ pass 4\nℹ fail 0", {}),
    (PASS.replace("tests 4", "tests 5") + "ℹ skipped 1", {}),
    ("ℹ tests 0\nℹ pass 0\nℹ fail 0", {}), (PASS + PASS, {}),
    (PASS, {"code": 1}), (PASS, {"code": "1"}), (PASS, {"status": "running"}), (PASS, {"status": "error"}),
    ("ℹ tests 1\nℹ pass 8\nℹ fail 0", {}),
    (PASS, {"truncated": True}), (["not text"], {}),
])
def test_incomplete_and_ambiguous_observations_never_verify(output, options):
    row, = check_results(_part("node --test file.ts", output, **options))
    assert row["status"] == "unknown"


def test_dev_build_results_require_real_runner_text():
    command = "cd project && npx --yes devecocli build 2>&1 | tail -30"
    passed, = check_results(_part(command, "Build completed successfully"))
    failed, = check_results(_part(command, "BUILD FAILED in 2s"))
    no_proof, = check_results(_part(command, "build command done"))
    assert (passed["kind"], passed["status"], failed["status"]) == ("build", "passed", "failed")
    assert no_proof["status"] == "unknown"
    row, = check_results(_part("SETTING=yes devecocli build --modules entry", "> hvigor \x1b[32mBUILD SUCCESSFUL in 2s"))
    assert row["status"] == "passed"


def test_experiment_checks_use_tool_results_only():
    result = {"observed": True, "source_unchanged": True, "passed": True, "counts": {"tests": 1, "pass": 1, "fail": 0}}
    part = _part("", json.dumps(result), tool="experiment_check")
    part["state"]["input"] = result
    passed, = check_results(part)
    assert (passed["status"], passed["suite"], passed["total"]) == ("passed", "experiment_check", 1)
    part["state"]["output"] = json.dumps({**result, "passed": False, "counts": {"tests": 1, "pass": 0, "fail": 1}})
    failed, = check_results(part)
    assert failed["status"] == "failed"
    assert failed["scope"] == passed["scope"]
    for change in ({"observed": False}, {"source_unchanged": False}, {"passed": False}, {"failures": ["test failed"]},
                   {"counts": {"tests": 1, "pass": True, "fail": 0}}):
        part["state"]["output"] = json.dumps({**result, **change})
        assert check_results(part)[0]["status"] == "unknown"


def test_legacy_experiment_tap_and_separate_sdk_outcomes():
    node = {"stdout": PASS.replace("ℹ", "#"), "exit_code": 0}
    sdk = {"passed": False, "exit_code": 1}
    test, = check_results(_part("", json.dumps(node), tool="experiment_check"))
    assert test["status"] == "passed"
    output = {"node": node, "sdk": sdk, "source_unchanged": True}
    rows = check_results(_part("", json.dumps(output), tool="experiment_check"))
    assert [(r["kind"], r["status"]) for r in rows] == [("test", "passed"), ("build", "failed")]


def test_edit_acceptance_and_error_are_activity_only():
    part = _part("", "accepted", tool="experiment_edit")
    part["state"]["input"] = {"filePath": "/private/source/Timer.ets", "newText": "not for display"}
    edit, = check_results(part)
    assert (edit["kind"], edit["suite"], edit["reason"]) == ("edit", "Timer.ets", "edit_recorded")
    assert "private" not in str(edit) and "not for display" not in str(edit)
    part["state"]["status"] = "error"
    assert check_results(part)[0]["status"] == "failed"
    assert not check_results(_part("", PASS, tool="read"))
    assert not check_results({"type": "text", "text": PASS})
