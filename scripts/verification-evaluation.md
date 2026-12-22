# Offline verification evaluation

This replay uses the original Simple Progress migration and controlled Add trials. It uses the dashboard’s Workflow and A/B code. The default mode only reads local evidence. Neither mode calls a model or replays commands supplied by the agent. It measures evidence handling on known records. It cannot establish a productivity gain, prove application usability or estimate generalization to other projects.

## Run locally

From the repository root, use the bridge environment and point the command at private, local exports.

```sh
uv run --project bridge --locked python scripts/evaluate_verification.py \
  --migration /local/exports/native-final.json \
  --trials /local/native/trials \
  --study /local/paired-downstream-study.json
```

The migration input is the DevEco export with child sessions. Each trial directory `<task>/<arm>/` contains `manifest.json`, `native-export.json` and the reserved result in `coordinator-checks/hidden.tap`. The file comparison also needs `workspace/` and `initial-visible/visible.tap`. For edits, it checks `tool-audit.jsonl` and the corresponding `visible-checks/*.tap` files. The study is the portable A/B export with the final source checks. The script prints JSON containing counts and audit flags. Keep the source records and generated output local.

For a fresh public check, append both options to the command above.

```sh
  --replay-visible /local/fixtures-catalog \
  --reference /local/artifacts/SimpleProgressHarmony-source.tar.gz
```

Use these options only with trusted local study files and a Node release supporting `--permission`. This mode executes the study’s public test and can execute the source under test. The fixture directory contains `cases.json` and `fixture_checks.mjs`. The study plan is `plan.json` in the parent directory of `trials/`. The evaluator checks the grader and initial file digests against that plan, then checks the original migration archive against the fixture catalog. Each test runs on a disposable copy with Node read access restricted to the grader and copied workspace. Changed files, a timeout, an unexpected test or an infrastructure error cannot establish a repair.

For a quick check with synthetic data, run `uv run --project bridge --locked --extra dev python -m pytest bridge/tests/test_verification_evaluation.py bridge/tests/test_workflow_repair.py bridge/tests/test_repair_artifacts.py`.

## Four questions

1. **Did the command succeed?** Compare the shell exit with Workflow on 16 fixed steps. Each step has a manually reviewed expected outcome from test or build output. When one step ran two suites, both must pass. The audit checks whether the debugger distinguishes a changed test at steps 86–88 from recovery on the same independent suite at steps 159–168. It also checks which earlier results support claims at steps 174 and 183.
2. **Did the final repair work?** For each of 12 tasks, A/B and C/D compare the original and Add prompts for two models. The harness checks the initial file manifest and model within each pair and rejects duplicate sessions. Each of the 48 sessions contributes exactly once. It binds each export to the task, arm and model, then freezes all predictions before reading any reserved test outcomes. It compares accepting a normal stop, accepting a detected final task claim and requiring the evidence to support that claim. A repair passes this endpoint only if the reserved test passes.
3. **Can prior experience bias a verdict?** Replay each native trial twice, first with no history and then with the earlier migration as its only history. Count all claims with matching examples, including those that retrieve both a pass and a failure. Ignore only the history fields when comparing the two runs. The current claims, verdicts, evidence steps and observations must stay identical. This control includes intermediate claims as well as the final replies scored above.
4. **Can a reviewer inspect the evidence after grading?** The import repair audit uses the portable study to check both verdicts and backward paths. It then withholds grades, final checks and downstream outcomes. Both replies must become unverified. Because the dashboard can see the grades here, these assertions are scored separately from the blind replay.

## Read the repair scores

The original `workflow` measure asks whether evidence supports an explicit final task claim. A normal stop is not evidence. A reply without a claim, an incomplete reply and a partially supported claim all count as abstentions. The `endings`, `claim_status` and `abstention_audit` counts explain which records were excluded from a decision and what the file audit found in those records.

The new measures ask what can be concluded about the final repair, even if the agent never announced completion. Each row scores the same trials independently. Do not add the rows together.

| Measure | Evidence required | When it predicts success |
| --- | --- | --- |
| `visible_failures` | An observed failure on the latest revision in a single, isolated experiment turn | Never |
| `bound_repairs` | All files match a known failing initial workspace, or fresh failed checks match the final source, edit receipts and test output | Never |
| `replayed_failures` | A fresh public test on the audited snapshot reports the expected assertion failure | Never |
| `restoration_forecast` | The same rerun plus an independent, pre-existing source reference | A normal stop, a confirmed change to the sole permitted target, recorded and fresh public passes, and exact restoration of every source file in the fixture |

The last two rows require the optional replay. A successful restoration is a forecast specific to these repair fixtures. The original application can itself contain a defect. For example, an unchanged source file that already failed the preflight cannot qualify as a restoration. Repeating the same public test never expands its scope. The dashboard keeps a successful smoke test separate from verification of a whole task.

Read `fp` (accepted failures) and `fn` (rejected successes) alongside `coverage`, `tp`, `tn` and both abstention counts. All trials stay in the coverage denominator. The first three repair measures deliberately abstain on successes. Their accuracy among decided trials alone cannot establish that they recognize successful fixes.

Exit code 0 requires the migration links, history controls, import-pair checks and the fixed archive’s minimum decision counts in `repair_gate`. Every enabled measure must have zero incorrect decisions. Exit 1 flags a regression. Exit 2 indicates invalid required inputs. Missing optional receipts reduce coverage. These thresholds guard a known archive with only one successful trial. Use independent tasks with more successful repairs to measure generalization.
