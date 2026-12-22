"""Optional pre-grade audit for trusted, local Simple Progress fixtures only."""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

from trajviz_obs.repair_artifacts import visible_result, workspace_snapshot


def _run_public(grader: Path, source: Path, task: str, target: str, expected: dict) -> bool | None:
    """Run only the registered visible test on a disposable read-only copy, never a recorded command."""
    if target not in expected or workspace_snapshot(source) != expected:
        return None
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder).resolve() / "workspace"
        shutil.copytree(source, root, symlinks=True)
        if workspace_snapshot(root) != expected:
            return None
        env = {"TZ": "UTC", "LANG": "C", "PILOT_CASE": task, "PILOT_TARGET": str(root / target),
               "PILOT_SUITE": "visible", "PILOT_WORKSPACE": str(root)}
        node = shutil.which("node")
        if not node:
            raise ValueError("The optional public replay requires Node with permission support.")
        try:
            run = subprocess.run([node, "--permission", f"--allow-fs-read={root}", f"--allow-fs-read={grader}",
                                  "--test-reporter=tap", str(grader)], cwd=root, env=env, capture_output=True,
                                 text=True, timeout=12, check=False)
        except subprocess.TimeoutExpired:
            return None
        result = visible_result(task, run.stdout)
        if (result is None or run.returncode != int(not result) or workspace_snapshot(root) != expected):
            return None
        return result


class PublicReplay:
    """Keep the optional controlled test and reference comparison separate from native verification."""

    def __init__(self, trials: Path, fixtures: Path, reference: Path):
        plan = json.loads((trials.parent / "plan.json").read_text(encoding="utf-8"))
        self.initial = plan["fixture_hashes"]
        self.grader = (fixtures / "fixture_checks.mjs").resolve(strict=True)
        if hashlib.sha256(self.grader.read_bytes()).hexdigest() != plan["grader_implementation_sha256"][self.grader.name]:
            raise ValueError("The visible grader differs from the original plan.")
        cases = json.loads((fixtures / "cases.json").read_text(encoding="utf-8"))
        self.targets = {case["id"]: case["model_relative_path"] for case in cases}
        digest = hashlib.sha256(reference.read_bytes()).hexdigest()
        if len(self.targets) != len(cases) or any(case["source_archive_sha256"] != digest for case in cases):
            raise ValueError("Unmatched source reference or duplicate case.")
        self.reference = {}
        with tarfile.open(reference) as archive:
            for member in archive:
                if member.isfile():
                    if member.name in self.reference or member.size > 2**20:
                        raise ValueError("Ambiguous reference file.")
                    self.reference[member.name] = hashlib.sha256(archive.extractfile(member).read()).hexdigest()

    def assess(self, directory: Path, task: str, initial: dict, final: dict, evidence: str, stopped: bool) -> str:
        """A visible pass alone never predicts success. Exact restoration is a separate, scoped forecast."""
        target = self.targets[task]
        if initial != self.initial[task] or evidence == "insufficient":
            return "insufficient"
        root = directory / "workspace"
        # Use the exact snapshot from the receipt audit. _run_public rejects later replacements.
        if final.keys() != initial.keys() or any(final[k] != v for k, v in initial.items() if k != target):
            return "insufficient"
        passed = _run_public(self.grader, root, task, target, final)
        if passed is None or (evidence == "visible_pass" and not passed):
            return "insufficient"
        if not passed:
            return "replayed_failure"
        if (evidence == "visible_pass" and stopped and target != "TASK.md" and final[target] != initial[target]
                and all(self.reference.get(k) == v for k, v in final.items() if k != "TASK.md")):
            return "restored_reference"
        return "unconfirmed_pass"
