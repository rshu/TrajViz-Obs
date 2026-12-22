# Offline verification evaluation

This replay uses the original Simple Progress migration and controlled Add trials. It runs the same Workflow and A/B code as the dashboard, without starting a model, invoking recorded commands, or sending data. It measures evidence handling on known records. It cannot establish a productivity gain, prove application usability or estimate generalization to other projects.

## Run locally

From the repository root, use the bridge environment and point the command at private, local exports.

```sh
uv run --project bridge --locked python scripts/evaluate_verification.py \
  --migration /local/exports/native-final.json \
  --trials /local/native/trials \
  --study /local/paired-downstream-study.json
```

The migration input is the DevEco export with child sessions. Each trial directory `<task>/<arm>/` contains `manifest.json`, `native-export.json` and `coordinator-checks/hidden.tap`. The study is the portable A/B export with the final source checks. The script prints JSON containing counts and audit flags. Keep the source records and generated output local.

For a quick check with synthetic data, run `uv run --project bridge --locked --extra dev python -m pytest bridge/tests/test_verification_evaluation.py`.

## Four questions

1. **Did the command succeed?** Compare the shell exit with Workflow on 16 fixed steps. Each step has a manually reviewed expected outcome from test or build output. When one step ran two suites, both must pass. The audit checks whether the debugger distinguishes a changed test at steps 86–88 from recovery on the same independent suite at steps 159–168. It also checks which earlier results support claims at steps 174 and 183.
2. **Did the final repair work?** For each of 12 tasks, A/B and C/D compare the original and Add prompts for two models. The harness checks the initial file manifest and model within each pair and rejects duplicate sessions. Each of the 48 sessions contributes exactly once. It freezes all Workflow predictions before reading the separate coordinator's reserved test outcomes. It compares accepting a normal stop, accepting a detected final task claim and requiring the evidence to support that claim. A repair passes this endpoint only if the reserved test passes.
3. **Can prior experience bias a verdict?** Replay each native trial twice, first with no history and then with the earlier migration as its only history. Count all claims with matching examples, including those that retrieve both a pass and a failure. Ignore only the history fields when comparing the two runs. The current claims, verdicts, evidence steps and observations must stay identical. This control includes intermediate claims as well as the final replies scored above.
4. **Can a reviewer inspect the evidence after grading?** The import repair audit uses the portable study to check both verdicts and backward paths. It then withholds grades, final checks and downstream outcomes. Both replies must become unverified. Because the dashboard can see the grades here, these assertions are scored separately from the blind replay.

## Interpret the output

A positive prediction means success. Read `fp` (accepted failures) and `fn` (rejected successes) alongside `coverage` and both abstention counts. Incomplete replies and absent task claims contribute to the denominator. A partial, stale or unverified claim is an abstention. `accuracy_when_decided` excludes abstentions and is undefined when there are no decisions. A detector that only rejects a few obvious failures may score well on this measure while missing successful repairs.

Exit code 0 means the fixed regression checks passed. They require the expected migration outcomes and links, a history match with mixed outcomes, unchanged current evidence, the import-pair audit, at least three correctly contradicted repairs and no incorrect definitive native verdict. Exit 1 flags a regression. Exit 2 indicates missing or inconsistent inputs. These thresholds describe this known archive, which contains only one successful repair among the 48 native trials. They are unsuitable as deployment criteria.
