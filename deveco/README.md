# TrajViz Obs for DevEco Code

An experimental adapter for inspecting DevEco Code session trajectories and how each model request is constructed. With complete request capture enabled, **Prompt Evolution** shows the serialized provider request and links it to its native assistant step. The adapter shares TrajViz's Python analysis engine, runtime dashboard, and separate Captured components panel with the other adapters.

The adapter targets **DevEco Code 0.2.6**. Install the terminal entry to inspect the current session without a model turn. The agent entry adds the `obs` tool and optional prompt capture. Both use a **`plugin` array (singular)**.

## Install from a checkout

Requires DevEco Code, Git, [Bun](https://bun.sh) **1.3.0+**, and either [uv](https://docs.astral.sh/uv/) or **Python 3.11+ with `venv` and `pip`**. The default analysis engine is TrajViz **0.7.1**. First-time setup needs network access to install the private TrajViz runtime.

From a checkout containing the `deveco` directory:

```sh
cd /absolute/path/TrajViz-Obs/deveco
bun install --frozen-lockfile
bun run build
```

For native slash commands, add the terminal entry to `~/.config/deveco/tui.json`. In both files, preserve existing settings and append to any existing `plugin` array.

```json
{
  "plugin": ["file:///absolute/path/TrajViz-Obs/deveco/dist/tui.js"]
}
```

For the agent tool and capture hooks, add the agent entry to `~/.config/deveco/deveco.jsonc` or your project's `deveco.jsonc`.

```jsonc
{
  "plugin": ["/absolute/path/TrajViz-Obs/deveco/dist/index.js"]
}
```

Keep the checkout and its dependencies in place. Quit DevEco Code and relaunch it from the project you want to inspect.

```sh
deveco /absolute/path/to/project
```

## Run a fixed test plan (optional)

The default plugin observes the session. To run tests, enable the separate `dist/validation.js` entry in a trusted project. It registers a single tool called `run_validation`. The agent supplies a suite name. The host chooses the executable, files, test suites, expected counts and deadline.

This feature targets self-contained, flat Node test suites. Use a Node installation that supports `--permission`, `--test-isolation=none` and the TAP reporter. Node 26 was used for the integration checks. The runner copies the declared inputs into a private temporary directory, limits Node's filesystem reads to that directory and runs each suite in its own process with a minimal environment. Only enable it for code and tests you trust. Node permissions alone cannot safely isolate hostile code.

### Configure the runner

From the project root, review the test files and calculate their SHA-256 digests.

```sh
shasum -a 256 test/independent.test.mjs test/project.test.mjs
```

Add the validation entry alongside your current plugins in a host-controlled configuration for that workspace. Substitute your absolute paths, reviewed digests and expected test counts. Include every source dependency under `files`. The two test entry points are added automatically. Keep the configuration outside the agent's write permissions.

```json
{
  "plugin": [
    "/absolute/path/TrajViz-Obs/deveco/dist/index.js",
    [
      "/absolute/path/TrajViz-Obs/deveco/dist/validation.js",
      {
        "workspace": "/absolute/path/project",
        "node": "/absolute/path/to/node",
        "policy": "all",
        "files": ["src/countdown.ts"],
        "suites": [
          {"name": "independent", "path": "test/independent.test.mjs", "tests": 28, "sha256": "<reviewed digest>"},
          {"name": "project", "path": "test/project.test.mjs", "tests": 14, "sha256": "<reviewed digest>"}
        ],
        "timeoutMs": 10000
      }
    ]
  ]
}
```

Restart DevEco Code and ask the agent to call `run_validation` with `{"suite":"independent"}`. With the default `all` policy, the runner executes every required suite in the configured order even if the first one fails. No second model turn is needed to schedule the next suite. An agent can still choose to skip the tool entirely. Require a complete receipt for the intended revision before accepting a pass.

### Interpret a result

- **Passed** requires the expected test counts, consistent TAP results and successful exits for every suite.
- **Failed** records a confirmed assertion failure, even if another suite passes. Check `remaining` and the per-suite results to see whether the entire plan ran.
- **Incomplete** means the evidence cannot justify a pass. Examples include skipped tests, timeouts, unsupported output and missing checks. Invalid paths, changed test digests and a changed source snapshot reject the call.

The receipt contains the input revision, suite counts, exits, durations and which suites actually ran. Workflow links a subsequent one-word `PASS`, `FAIL` or `INCOMPLETE` to the preceding check and shows disagreements in English and Simplified Chinese. A green test plan covers its declared tests only. Build, device and interaction checks require their own evidence.

For a comparison run, use `"policy": "single"` with the same configuration, tool name and prompt. Each invocation runs the requested suite. The host combines receipts for an unfinished plan only within the same session, user turn and input revision. Repeat a request to rerun that suite. A completed round clears the partial state.

To compare the policies fairly, start each arm with a fresh copy of the same files, fixed model settings and equal budgets. Alternate the order and control prompt caching. Count missing suites and incorrect conclusions separately. Include all turns and retries in token, time and cost totals.

## Check a HomeTrans migration and record each phase

The optional `dist/migration.js` entry adds one tool, `migration_check`. The default observer stays read-only. The host chooses the workspace, product, checks, source files and a private directory outside the project. In manual mode the model selects only a phase. Each completed invocation records the findings, including blocked and failed checks. It never signs, installs or approves an app.

### Check setup without running project code

Create a private output directory outside the workspace and keep it and the plugin configuration outside the agent's write access. Append the entry to the DevEco Code plugin list and replace the example paths. Use a new `runId` for a new migration.

```json
{
  "plugin": [
    [
      "/opt/TrajViz-Obs/deveco/dist/migration.js",
      {
        "workspace": "/work/SimpleProgressHarmony",
        "outputDir": "/private/checkpoints",
        "runId": "simple-progress",
        "environment": {
          "product": "default",
          "sdkManifest": "/opt/command-line-tools/sdk/default/openharmony/ets/oh-uni-package.json",
          "precheckEntry": ".deveco/hometrans-scripts/hmos-precheck/index.mjs"
        },
        "platformRequests": ["requests/canvas.json"]
      }
    ]
  ]
}
```

Restart DevEco Code and call `migration_check` with `{"phase":"preflight"}`. The tool reads the selected product in `build-profile.json5`, the installed ETS manifest, the HomeTrans entry and importers, and the local `jsonc-parser` package and main file. It never installs a dependency. A static pass confirms file presence and API alignment. Runtime checks can still fail.

Use `platformRequests` for workspace-relative HomeTrans request JSON files. Each must provide an explicit `api_level` or `api_version`. A request for API 22 on an API 26 target blocks the phase. A missing or ambiguous API value gives an incomplete result. Omit this list when no request exists yet. For a known command-line override, also set `environment.requestedApiLevel`. The tool checks the supplied inputs only. It cannot intercept unrelated shell commands or enforce their flags.

### Run the full check on a trusted project

To enable `{"phase":"implementation"}` and `{"phase":"review"}`, add this `checks` object alongside `environment` in the same configuration. Both phases run fresh checks. Use the first after implementation and the second after review.

```json
{
  "checks": {
    "node": "/opt/node/bin/node",
    "commandlineTools": "/opt/command-line-tools",
    "changed": [
      "entry/src/main/ets/pages/Index.ets",
      "entry/src/main/ets/model/CountdownModel.ts"
    ],
    "timeoutMs": 30000
  }
}
```

**Trust boundary.** Enabling `checks` executes the configured HomeTrans code, its dependencies and SDK tools with the host user's privileges. Use a trusted checkout and a reviewed tool installation protected from agent edits. The runner launches Node directly with fixed arguments and a private temporary output directory. It applies a timeout to the CLI. This does not isolate arbitrary project code or its subprocesses.

- Set `changed` to the complete set of changed files under review. The host supplies this list. Omitted changes have no coverage guarantee. Both static backends must report the same ETS inventory. A suppression or uncovered file requires review, even if the CLI exits successfully.
- To include behavioral tests, add `checks.validation` with `files`, `suites` and optional `timeoutMs` from the fixed test plan above. The runner uses the same workspace and Node executable, runs all suites and records their counts separately. A confirmed assertion failure fails the phase. Missing evidence cannot pass.
- The host compares inputs before and after execution, including the declared files, test files, SDK and setup evidence, plus project ETS, TS, MJS, JSON and JSON5 files outside dependency, build and cache directories. Keep the SDK and installed dependencies fixed. Source tracking is bounded to 32 MiB and 32,768 directory entries. Use a fresh check after a change.
- A returned `passed` covers the requested checks only. `blocked` identifies a prerequisite problem. `incomplete` indicates missing or inconsistent evidence. `review` highlights a coverage gap or warning. `failed` records a confirmed error.

### Check a phase when its sub-agent returns

For HomeTrans workflows that use the foreground `task` tool, add an `automatic` mapping beside `environment`. The names must match the configured DevEco sub-agents. Include the `checks` object above for implementation and review.

```json
{
  "automatic": {
    "preflight": "logic-context-builder",
    "implementation": "logic-coder",
    "review": "code-reviewer"
  }
}
```

This mode removes the model-facing `migration_check` tool. DevEco runs the mapped checks as part of the task return. The planner's return triggers the setup check, the coder's return triggers implementation checks and the reviewer's return triggers fresh review checks. Map only `preflight` to check setup alone. Omit `automatic` to restore manual calls.

The host matches the task start and return by session and call ID, then checks the child session, workspace, agent and completion time. A cancelled, background, unrelated or unverified delegation produces no passing receipt. A resumed agent must finish its new assignment. No check is triggered by a text claim, a general idle event or an arbitrary file change.

The parent receives a short summary in its existing task result. Inspect `metadata.trajvizMigration` on that result to locate the receipt. A failed check preserves the original task answer and appends the finding. A host error can leave the result incomplete without a checkpoint. A blocked result prevents that invocation from running further checks. The hook does not stop unrelated tools or enforce release policy.

Use a trusted workspace. In automatic mode a configured delegation can start the same host executables as a manual invocation without a separate model request. Keep the scripts and dependency installation protected from changes by the agents under test.

### Read a checkpoint

Open `<outputDir>/<runId>/pipeline-manifest.md` and follow a row to its JSON receipt. The recorder rebuilds the table from the receipts. Identical evidence for the same phase and revision reuses the existing row, including after restart. A new revision or result adds a row. The manifest keeps the first observation time for each distinct state. A repeated state may already appear earlier in the table. Use the returned checkpoint identifier to locate it.

The directory is private host state. Keep manual notes separately. An edited manifest or an unrelated file stops the recorder. A failed index update can be retried from the JSON receipts. If a process was killed, first confirm no writer is active and inspect the run directory for an abandoned `.writing` lock or temporary file. Preserve the receipts before recovery. Start a new run after 1,000 distinct records.

The final approval stays pending. A skipped tool call creates no evidence. Verify that the intended revision has a receipt before accepting an agent's claim.

## Inspect a session

Complete an assistant response, then run one of these commands in the terminal or choose it in the command palette. Use each command on its own, without arguments.

| Terminal command | Result |
| --- | --- |
| `/obs` | Shows elapsed time, context usage, tool failures and the top issue with a suggested next step |
| `/obs-patterns` | Shows the top pattern, cited steps and what to check next. Open **Patterns** in the dashboard for all findings. |
| `/obs-dashboard` | Starts or reuses the current session's local dashboard and shows its browser URL |
| `/obs-dashboard-stop` | Stops the current session's terminal dashboard |
| `/obs-cancel` | Cancels an inspection or setup in progress |

The first inspection may install the private Python environment. The terminal shows setup progress. To view the full trajectory, run **`/obs-dashboard`** and open the returned URL. DevEco uses a hyphen in this command. A message such as `/obs dashboard` may go to the coding model.

### Agent tool

For additional diagnostics, ask the agent to invoke the **`obs` tool**.

```text
Call the obs tool with command "dashboard" and show me the returned local URL.
```

The tool input is `{ "command": "dashboard" }`. DevEco may use its configured coding model to select the tool. The terminal and the agent tool manage separate dashboard processes. Stop a dashboard through the same interface that started it.

| Tool command | Result |
| --- | --- |
| `help` | Supported commands and syntax |
| `update --check` | Loaded, installed, and official Obs versions |
| `overview` / `brief` | Session summary / brief diagnostics |
| `patterns` | Ranked findings with evidence and suggested checks. Use `view hotspots` for raw rankings. |
| `issues`, `health`, `agents`, `context`, `timeline` | Diagnostic views |
| `view` / `view <id> --limit 25 --offset 0 --json` | View catalog / a paged diagnostic view |
| `view prompt_construction --request-id <id>` | Inspect a captured request when enabled, otherwise an estimated transcript boundary |
| `dashboard` / `dashboard --port 7863` | Start a localhost browser dashboard |
| `dashboard stop` | Stop this session's dashboard |
| `doctor` | Check the core runtime and optional features without installing packages |
| `sessions 20` | List project sessions by ID, local time, available token and file counts, and title. `*` marks the open session. |
| `issue_export` | List numbered issues and save bilingual suggestions to `issues.json` in the session folder. The `[auto-fix]` marker applies to hosts with session forking. DevEco Code only exports issues. |
| `json` | Export the selected trajectory and views to the adapter's artifact directory |

The tool inspects the open session. To inspect another one, resume it from the project directory with `deveco --session <id>`. Listing sessions uses only project metadata and leaves the open session unchanged.

Views return up to 25 rows by default. For large results, add `page.count` to `page.offset` to request the next page with `--offset`. If a single row exceeds the 64 KiB tool limit, open the complete local file at `path`.

`--request-id` accepts an exact, nonempty ID of up to 4,096 characters and only applies to `view prompt_construction`; quote IDs containing spaces, and use `--request-id="-leading-dash"` for a leading dash. Omitting it uses the view’s default selection. With complete capture enabled, the built-in **Prompt Evolution** tab and this view read the host-selected session's private HTTP request evidence. Without it, they show estimated transcript candidates. The separate component observations below do not establish final request membership.

Use `dashboard stop` before changing the port of an existing dashboard. The browser dashboard shows steps, tools, timing, usage, and available subagent evidence. Missing measurements remain unknown. The adapter refreshes a private native source while the dashboard is open; use the dashboard's **Load** control to update the displayed trajectory. The Captured components tab has a separate **Refresh captures** action. If native refresh fails, the last successful copy remains available with a stale-source warning; retry `overview` or `dashboard` to refresh it.

The adapter keeps runtime and session artifacts under `~/.cache/trajviz-obs/deveco` by default (`XDG_CACHE_HOME` changes the cache parent). It does not install skills or modify HomeTrans configuration. The initial DevEco adapter does not collect usage telemetry.

## Capture complete provider requests

This opt-in path is implemented for **DevEco Code 0.2.6's HTTP provider transport**. It records the request body after the provider adapter has serialized it, including the actual system/developer messages, tool schemas, conversation, and generation parameters present in that JSON. It observes the body at a local proxy boundary; it does not reveal provider-side prompt processing or exact tokenization.

Enable the agent entry in `deveco.jsonc` as described above. Each selected provider must already have an explicit `provider.<id>.options.baseURL` in DevEco configuration. Replace the example endpoint with the provider URL you already use.

```jsonc
{
  "provider": {
    "my-provider": { "options": { "baseURL": "https://your-provider.example/v1" } }
  }
}
```

Complete request capture also uses Node.js for the launcher (tested with Node 26.13.1). Run it with the selected provider IDs:

```sh
capture_dir="$(mktemp -d)"
capture_dir="$(cd "$capture_dir" && pwd -P)"
export TRAJVIZ_OBS_REQUEST_CAPTURE_PROVIDERS=my-provider
node /absolute/path/TrajViz-Obs/deveco/scripts/capture-run.mjs \
  --capture-root "$capture_dir" -- deveco /absolute/path/to/project
```

The launcher enables request capture for this process, starts a private loopback OpenTelemetry collector, and sets DevEco's log level to INFO. The plugin routes only the selected providers through a fixed-upstream loopback proxy using its in-memory configuration. Authentication headers are forwarded to that same provider and excluded from capture files. Upstream HTTPS uses normal certificate verification; this path uses public host APIs without TLS interception or changes to the installed DevEco binary. Experimental native-LLM transport and redirects are outside this capture path. Existing conflicting OpenTelemetry settings cause the launcher to stop with an explanation.

After a response, ask the agent to invoke:

```text
Call obs with command "dashboard" and return its local URL.
Call obs with command "view prompt_construction --json".
```

Open **Prompt Evolution** and select a request. Its evidence is `captured` / `recorded_request`; the JSON view retains `serialized_body`, its SHA-256 digest, byte count, and the lossless `request_body` JSON. `view prompt_construction --request-id <id> --json` selects one exact physical request. Use the dashboard's **Load** control to refresh native steps; request-view reads also re-read the capture journal, so a late identity export can resolve a pending link.

### Inspect components and per-step changes

The request selector identifies the native assistant step and each physical request attempt. Open **Prompt snapshot** for the selected request's component inventory:

- **System instructions:** top-level instructions and system/developer messages.
- **Tool definitions:** complete tool objects, including descriptions and parameter schemas.
- **Conversation messages:** message roles, full content blocks, tool calls and results. File contents and attachments remain at their actual location in these objects.
- **Request settings:** individual remaining fields such as model, sampling, output limits and response-format options.

Each entry shows its JSON pointer in `request_body`, its recorded order, a content hash, and its decoded JSON value. The component byte count measures a canonical JSON projection; the separate body byte count and SHA-256 describe the original HTTP bytes. Long values have an explicitly bounded preview. **Evidence JSON** retains the complete value at the displayed pointer, along with `serialized_body` for the original body.

Open **Changes** to inspect additions, removals, updates, retained content and position changes against the labeled baseline. Expand a changed component for its exact before/after values and text diff. Unchanged content stays collapsed. Matching uses stable component identities where available and unambiguous content alignment; a new message is an addition, even if it discusses an earlier file. Ambiguous replacements remain additions/removals. A shifted array index alone does not mean the content changed.

Choose **Summarize changes** for a comparison between consecutive assistant steps in the same agent session. The analysis identifies the key change, explains its possible effect on the next decision, and suggests a specific verification. It uses bounded, credential-redacted excerpts of the changed prompt modules and tool titles and statuses from the later step. The model configured in **Settings** replies in the dashboard language. A comparison needs a complete captured request at each step and an identified baseline attempt.

Inventory materialization is capped at 4,096 components. The HTML lists at most 600 entries and bounds text previews; the complete raw request remains in Evidence JSON. An incomplete inventory is labeled and never used to infer additions or removals.

A missing or ambiguous baseline makes the comparison unavailable; it does not mean the previous prompt was empty. Request attempts remain separate, and a native-order comparison does not prove request-parent lineage or what influenced the model. The JSON view exposes the same inventory and comparison in `selected_request.component_inventory` and `selected_request.component_delta`.

### Follow an agent call in Workflow

In **Workflow**, the **Agents** tree shows the session hierarchy and the number of visible assistant steps in each session. Narrow screens use the **Agent** menu. Select an agent to open its first visible assistant step, or a user step if there are no visible assistant steps. Empty sessions and steps outside the Workflow display limit are identified separately.

1. Choose a step in the **Step timeline**. You can also use the arrow keys and Enter. The preview shows an excerpt of the first assistant text and up to three tool calls grouped by name and status. For example, `bash +1` means the step includes a second tool call. **Tool finished** describes the invocation. The evidence panel shows what the check found.
2. Under **Step into**, select a delegation. **Step over** advances within the same agent. **Step out** returns to the numbered parent step and highlights the original call. Repeated delegations to one agent in a single step have separate call numbers.
3. When you open a shared session directly, use **Return to call** to choose a caller. The timeline covers the whole session. The chosen path stays with you through nested calls. **Mark step** saves the step, call path and highlighted delegation. **Go to mark** restores them, even from another visit to the same step.
4. **Inspect step** opens the arguments and output. **Back to trace navigation** keeps the same step selected. When a verified request is available, **Captured request** opens it in Prompt Evolution.

### Debug a run with the agent swimlane

Open **Workflow → Agent swimlane** on a native DevEco trace. Each row is one session. The horizontal axis follows Workflow step order. Gaps can include user prompts or another agent's work. A connector marks a confirmed delegation with a unique entry point. For shared sessions, choose the original call in **Return to call**.

- Select a cell to synchronize the agent tree, timeline, preview and step controls. Use **−** and **+** to zoom. Left and right move keyboard focus in recorded order. Home and End reach the first and last assistant steps. Enter selects the focused cell.
- **Next check** finds a test or build. **Next failure** finds a failed check, rejected edit or contradicted claim. Use the left arrow beside either control to search backward. These jumps cross agents. **Step over** stays in the selected session.
- Choose a replay breakpoint and use the previous or next match to find an unsupported claim, any completion claim, a recovery, an edit attempt, a test-file edit or a repeated tool call. Repetition means at least three consecutive calls with the same tool and inputs in one session and user turn.
- Follow **Evidence** to a supporting or conflicting step. **See recovery** and **Original failure** connect a failure and a later passing check of the same target. A passing rerun after a detected change to that test file or test count is flagged for review.
- **Earlier edit attempt** points to a preceding edit in the same session and user turn. The timing alone cannot establish what caused the result. Use **Back to #…** to retrace up to 32 jumps, preserving the original delegation path. Your marked step stays available.

Navigation replays the recorded activity locally. It leaves the live agent and project files untouched.

#### How to read the evidence

A shell can exit successfully even when its test runner reports a failure. For example, a command piping test output to `tail` can show exit code zero and 27 of 28 tests passing. Inspect the failed step, follow its recovery link and check which files changed between the two runs.

| Verdict | Meaning in Workflow |
| --- | --- |
| Verified | The recorded checks support the specific test or build assertion. |
| Contradicted | A relevant check or edit failed. |
| Partially verified | Some evidence supports the claim, but the full scope remains unconfirmed. |
| Unverified | No conclusive matching evidence is available. |
| Stale evidence | An intervening edit calls for another check. |

The verifier recognizes a limited set of English and Simplified Chinese completion statements. It uses earlier observations from the same agent session and user turn. It reads Node test summaries, DevEco CLI build output, supported experiment results and recorded edit operations. A new project edit in any agent can invalidate earlier results. A successful edit alone cannot prove the final file contents. Incomplete output, unrecognized commands and changes made outside the recorded edit tools can leave gaps. Use **Inspect step** to check the original evidence.

Workflow keeps the original result visible after a recovery. A green model test does not establish that a device interaction worked. For paired experiments, final task grades and downstream checks can provide additional evidence beyond the agent's own trace.

#### Use earlier runs and ask for a second look

From the repository root, start a live dashboard with an explicit earlier DevEco export. Repeat the history option to include more runs.

```sh
uv run --project bridge --locked python bridge/trajviz_obs_cli.py dashboard \
  --transcript current.json --verification-history earlier.json
```

**Earlier runs** shows the history input number in command-line order, its Workflow step, the matching file or test suite name, and the check result. The search uses up to 16 local JSON files totaling at most 64 MiB. It excludes overlapping sessions and requires earlier recorded messages to finish before the active run starts. The dashboard prefers the same named suite and can also match filenames from earlier edit attempts in the same turn. A filename match can refer to a different project. Earlier passes and failures are context only and never change the current verdict.

For a completion claim, select **Suggest a check with AI** to request a follow-up from the analysis model configured in **Settings**. Only this action sends a review request. The request includes the claim category, recorded verdict, relevant check results, current evidence step numbers, scenario counts when available and matching historical summaries. It omits raw claims, file names, paths, prompts and tool arguments. The model can suggest a check. It cannot run it or change the verdict. Verify its reasoning against the linked evidence.

#### Reproduce a Simple Progress review

In the recorded migration, jump from the failed check at step 159 to its recovery at 168. Use the previous check and earlier edit controls to see what changed. The model fix claim at 174 links to two passing suites at 172. The broader review at 183 also mentions nine scenarios. The recorded tests and build cover only part of that claim.

In **Comparison → Paired A/B experiments**, inspect both sides of the Add import repair. Start from the completion claim and follow its numbered links. On the baseline, trace step 4 back to the check at 3 and the rejected edit at 1. On the variant, follow step 6 to the check at 5, edit at 2 and file read at 1. **Back to verification** restores the corresponding side. The final behavior checks validate the import repair. Launch and interaction remain separate observations.

For a single-turn repair with the controlled experiment tools, select the final Workflow step. Even if the reply contains no completion claim, the evidence card can show a failed visible test, a visible pass with the overall repair still open, or an edit with no subsequent test. Select the numbered evidence link to inspect the last check. Only tests since the latest accepted edit count. Repeating the same test does not establish additional behavior.

The [offline evaluation protocol](../scripts/verification-evaluation.md) describes the controls, independent outcomes and coverage measures for these cases.

### Read the evolution chart

For each agent, the coverage list shows how many assistant steps have a verified HTTP request. You can open an agent’s latest verified request or follow its link to Workflow when a step is visible. Agents with missing captures remain in the list.

The chart orders requests as recorded, including requests from independent child agents. Colored request markers identify each agent context; dotted separators mark context switches. Compare requests within the same context when following its growth. A sudden drop at a switch can reflect a child agent's shorter history; prompt size alone does not establish compaction.

Instruction and tool markers are backed by captured request snapshots. A first snapshot, or one without a usable baseline, shows what was present. Later markers show additions, removals, updates, or moves derived from a complete request comparison. Hover text distinguishes **Observed in captured snapshot**, **Derived from request comparison**, and any separately supplied native event evidence. These derived markers do not claim that DevEco emitted a native instruction or tool event.

Empty lanes distinguish unavailable evidence from **No changes observed in compared requests**. **Compaction events unavailable** means that native edit/compaction telemetry is absent; request snapshots can still be complete. A message-history difference is shown as a derived comparison and does not establish that compaction occurred.

The step link follows an explicit chain: the public OpenTelemetry API identifies the active plugin span; exported parent spans lead to the nearest `SessionProcessor.process`; DevEco's INFO `process` log on that same trace/span supplies the native session and assistant message ID. The reader checks those IDs against the loaded native source before marking the mapping `verified`. If the final processor span has not ended, the complete exported `Plugin.trigger` → `LLMRequestPrep.prepare` → `LLM.run` chain can still reach its native identity log. Missing edges, conflicting evidence, or missing identity logs keep the body visible with no step link. A fast CLI exit can prevent DevEco from exporting its native logs. Compaction requests can link to their native summary assistant through the same proof; title and auxiliary requests remain unlinked. Timestamps and neighboring requests never supply an assistant identity.

For content comparison, a request may use the single captured request on the immediately preceding native assistant step as a display baseline. This shows actual added/removed body components, is labeled as a native-order comparison, and does not claim request lineage or causal influence. Ambiguous retry sets do not supply that baseline.

Each physical HTTP send receives a distinct request ID. SDK retries may share an invocation ID and assistant step; their recorded bodies stay separate. Native assistant usage is an aggregate and is not repeated across those attempts. Per-request billed usage remains unknown, and composition token counts remain estimates. A saved body can exist before forwarding finishes; `dispatch_status` and HTTP `status` describe that progress separately from body completeness.

Capture directories are owner-only (`0700`) and files are `0600`, with no symlink reads. Bodies are stored unchanged and may contain source code or sensitive text already present in the prompt. Defaults are 16 MiB per body and 512 MiB recorder storage; the bounded view reader accepts up to 512 requests and 64 MiB of bodies per snapshot. Component analysis is limited to 4,096 entries, 65,536 JSON nodes, and 128 levels per request; bodies beyond these analysis limits remain available in Evidence JSON, with composition and changes marked unavailable. The native trace journal is capped at 16 MiB / 65,536 rows. Unsupported, oversized, or incomplete attempts are excluded from complete prompt evidence; capture and storage errors fail closed.

Private capture files stay outside ordinary trajectory and JSON exports. An explicitly requested `view prompt_construction` can write its captured body to that view's artifact file, so choose an appropriate artifact destination. Browser uploads cannot select a capture root or acquire access by reusing a session ID. Stop capture by exiting the wrapped process and launching DevEco normally; existing private files remain on disk. Source details are in [request-capture.ts](src/request-capture.ts), [capture-run.mjs](scripts/capture-run.mjs), and the [private request reader](../bridge/trajviz_obs/deveco_requests.py).

## Enable prompt component capture

Capture is off by default. Enable the agent entry in `deveco.jsonc`, create a private destination and set both launch variables before starting DevEco Code.

```sh
private_dir="$(mktemp -d)"
private_dir="$(cd "$private_dir" && pwd -P)"
export TRAJVIZ_OBS_PROMPT_CAPTURE=1
export TRAJVIZ_OBS_PROMPT_CAPTURE_DIR="$private_dir/captures"
deveco /absolute/path/to/project
```

After a response, run `/obs-dashboard` or invoke `obs` with `command: "dashboard"` and open **Captured components**. Inspect composition, captured component content, and capture history. Use **Refresh captures** to include newer observations. To stop capture, unset both variables and relaunch DevEco Code. Existing capture files remain local.

The verified legacy hooks expose separate observations of system sections, message history, generation parameters, user messages, and compaction inputs. They do **not** expose the final provider request body. Observations stay in separate lanes without guessed request links; a hook without a trustworthy session identity is skipped. All current DevEco stages are independent `component.*` observations, shown as `comparison_status: unlinked_component`: automatic deltas and request-level comparisons are unavailable. Timeline, composition, and content inspection remain available. Later hooks or provider lowering may change inputs after an observation. Composition sizes are serialized bytes, not token measurements.

These passive component observations use the private writer and evidence limits described in [PROMPT_CAPTURE.md](../PROMPT_CAPTURE.md). Capture currently requires POSIX filesystem controls; Windows capture fails closed. These component sidecars are excluded from trajectory exports and usage telemetry and do not populate the built-in **Prompt Evolution** tab. Complete HTTP request capture above is a separate opt-in path that does populate that tab. Ordinary exports can retain native prompt evidence already present in the host trajectory.

## Update, remove, or troubleshoot

In the TUI, run `/obs-update-check` to see the installed and available revisions. Run `/obs-update` to review and confirm the update. It requires a clean official checkout on `main` tracking `origin/main`. Finish work in any session using the checkout before confirming. The updater fast-forwards to the reviewed revision, installs locked dependencies, and builds both entries.

When other adapters share this checkout, the Git update also advances their source. Rebuild their bundles separately, or use separate checkouts for independent updates.

Fully quit and reopen DevEco Code afterward. From the project directory, use `deveco --continue` for its most recent session or `deveco --session <id>` to resume a specific session.

For installs without the TUI entry, run these commands from the TrajViz-Obs checkout in a terminal:

```sh
bun deveco/scripts/update.mjs --check
bun deveco/scripts/update.mjs
```

If you are upgrading from a build that predates the updater, first fast-forward the checkout and rebuild with the installation commands above.

On an official checkout on `main`, using `obs` can show a native update toast. Set `TRAJVIZ_OBS_UPDATE_NOTICES=0` in DevEco Code’s launch environment to turn it off. To remove Obs, remove its entries from the DevEco and TUI config files and restart.

If native commands are missing, check the `file://` URL for `dist/tui.js` in `tui.json`. For a missing `obs` tool, check the absolute `dist/index.js` path in `deveco.jsonc`. Rebuild and restart the entire process after changes. If setup fails, verify Python or uv and network access, then run `/obs` again. The tool's `doctor` command checks an existing runtime without installing packages. DevEco account and model setup belong to the host. If the host requires product agreements before dispatch, review them with `deveco auth consent`.

## Validation status

A real **DevEco Code 0.2.6 + DeepSeek Flash** run using TrajViz **0.5.1** migrated the nine foreground Duration countdown scenarios from Simple Progress v1.5 using HomeTrans. The run exercised the `obs` tool, native history and confirmed child sessions, the browser trajectory dashboard, and the private capture panel (then named Prompt Explorer). Independent checks passed **25 tests** against the exact production countdown model, a **DevEco CLI 1.3.0** build against **API 26**, and the HomeTrans ArkTS/CodeLinter precheck. The resulting HAP is unsigned; device installation, UI rendering, screenshot parity, background behavior, and restart restoration were not validated.

The same saved native trace has also been replayed with TrajViz **0.7.1** across all **37 views**: 351 records from 13 sessions and 333 estimated prompt boundaries. Prompt Evolution computes composition for a bounded 200 of those boundaries and identifies transcript comparisons as estimates with unverified request lineage. The private panel still reads the 1,019 component observations independently. This replay made no new coding-model requests and did not repeat the migration or device validation.

A fresh **TrajViz 0.7.1** live run on **2026-11-26** used DevEco Code **0.2.6** and HomeTrans's planner, coder and reviewer to migrate the fixed Simple Progress v1.5 source into a new EmptyAbility project. It recorded **134 native records**, **4 sessions**, **128 estimated assistant boundaries**, **168 tool calls** and **392 independent component observations**. The application passed **11 project tests**, **28 independent tests of its production model**, the **API 26 SDK build** and the changed-ETS ArkTS/CodeLinter precheck. Review found **0 defects**. The unsigned HAP was not deployed; device acceptance remains unvalidated.

The Captured components panel labels the available boundaries as **System sections**, **Message history**, **User message**, **Generation parameters**, and **Compaction input**. These remain independent observations with no inferred request-level comparisons. Offline contract tests cover hook boundaries beyond those exercised in the case.

## Development

```sh
bun install --frozen-lockfile
bun run build
bun run typecheck
bun test
```

The build bundles canonical TypeScript helpers and packages the common Python bridge. Offline contract tests do not start a coding session or make model requests. Keep private sessions, captures, and test output outside the repository. Generated case reports and captured screenshots must remain local: do not commit, push, or embed them in pull requests.
