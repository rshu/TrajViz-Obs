# TrajViz Obs for DevEco Code

An experimental adapter for inspecting DevEco Code session trajectories and how each model request is constructed. With complete request capture enabled, **Prompt Evolution** shows the serialized provider request and links it to its native assistant step. The adapter shares TrajViz's Python analysis engine, runtime dashboard, and separate Captured components panel with the other adapters.

The adapter targets the plugin interface shipped with **DevEco Code 0.2.6**. It is separate from the OpenCode 2 adapter: DevEco Code uses a **`plugin` array (singular)** and loads the built JavaScript entry. The adapter also has a separate TUI entry for update commands.

## Install from a checkout

Requires DevEco Code, Git, [Bun](https://bun.sh) **1.3.0+**, and either [uv](https://docs.astral.sh/uv/) or **Python 3.11+ with `venv` and `pip`**. The default analysis engine is TrajViz **0.7.1**. First-time dashboard setup needs network access to install the private TrajViz runtime.

From a checkout containing the `deveco` directory:

```sh
cd /absolute/path/TrajViz-Obs/deveco
bun install --frozen-lockfile
bun run build
```

Add the built entry to `~/.config/deveco/deveco.jsonc`. Preserve existing configuration and append to an existing `plugin` array:

```jsonc
{
  "plugin": ["/absolute/path/TrajViz-Obs/deveco/dist/index.js"]
}
```

To enable native update commands, append the TUI entry to the `plugin` array in `~/.config/deveco/tui.json`:

```json
{
  "plugin": ["file:///absolute/path/TrajViz-Obs/deveco/dist/tui.js"]
}
```

Keep the checkout and its installed dependencies in place. A project-specific `deveco.jsonc` can use the same entry instead. Quit DevEco Code and relaunch it from the project you want to inspect:

```sh
deveco /absolute/path/to/project
```

## Inspect a session

Complete an assistant response, then ask the agent to invoke the plugin's **`obs` tool**, for example:

```text
Call the obs tool with command "help".
```

```text
Call the obs tool with command "dashboard" and show me the returned local URL.
```

The tool input is `{ "command": "dashboard" }`. Open the returned URL in your browser. The host may use its configured coding model to select the tool. The native TUI commands handle updates separately.

| Tool command | Result |
| --- | --- |
| `help` | Supported commands and syntax |
| `update --check` | Loaded, installed, and official Obs versions |
| `overview` / `brief` | Session summary / brief diagnostics |
| `issues`, `health`, `agents`, `context`, `timeline` | Diagnostic views |
| `view` / `view <id> --limit 25 --offset 0 --json` | View catalog / a paged diagnostic view |
| `view prompt_construction --request-id <id>` | Inspect a captured request when enabled, otherwise an estimated transcript boundary |
| `dashboard` / `dashboard --port 7863` | Start a localhost browser dashboard |
| `dashboard stop` | Stop this session's dashboard |
| `doctor` | Check the private analysis runtime |
| `sessions 20` | List saved sessions in the current project |
| `json` | Export the selected trajectory and views to the adapter's artifact directory |

`--request-id` accepts an exact, nonempty ID of up to 4,096 characters and only applies to `view prompt_construction`; quote IDs containing spaces, and use `--request-id="-leading-dash"` for a leading dash. Omitting it uses the view’s default selection. With complete capture enabled, the built-in **Prompt Evolution** tab and this view read the host-selected session's private HTTP request evidence. Without it, they show estimated transcript candidates. The separate component observations below do not establish final request membership.

Use `dashboard stop` before changing the port of an existing dashboard. The browser dashboard shows steps, tools, timing, usage, and available subagent evidence. Missing measurements remain unknown. The adapter refreshes a private native source while the dashboard is open; use the dashboard's **Load** control to update the displayed trajectory. The Captured components tab has a separate **Refresh captures** action. If native refresh fails, the last successful copy remains available with a stale-source warning; retry `overview` or `dashboard` to refresh it.

The adapter keeps runtime and session artifacts under `~/.cache/trajviz-obs/deveco` by default (`XDG_CACHE_HOME` changes the cache parent). It does not install skills or modify HomeTrans configuration. The initial DevEco adapter does not collect usage telemetry.

## Capture complete provider requests

This opt-in path is implemented for **DevEco Code 0.2.6's HTTP provider transport**. It records the request body after the provider adapter has serialized it, including the actual system/developer messages, tool schemas, conversation, and generation parameters present in that JSON. It observes the body at a local proxy boundary; it does not reveal provider-side prompt processing or exact tokenization.

Keep the plugin installed as above. Each selected provider must already have an explicit `provider.<id>.options.baseURL` in DevEco configuration. For example, replace this illustrative endpoint with the provider URL you already use:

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

**Trace navigation** shows the agent call path, the trace step number, and the current position within that agent. **Step into** follows a recorded delegation. Choose a child agent first when the step has several calls. **Step over** stays within the current agent. **Step out** returns to the recorded parent step and highlights the calling tool.

The **Agent** picker lists every verified session in the loaded trace, including nested sub-agents. It opens the first visible assistant step, or a recorded user step if no assistant step is visible. Agents with no visible steps show whether their history is empty or outside the Workflow step limit. If you entered an agent directly and it has several possible callers, choose a recorded caller before using **Step out**.

Step controls keep the navigator in view. **Inspect step** moves to the selected step’s details. The detail pane has a **Back to trace navigation** button. **Captured request** opens the verified request in Prompt Evolution, and **Mark step** saves a return point in the current trace.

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

Capture is off by default. Before starting DevEco Code, create a private destination and set both launch variables:

```sh
private_dir="$(mktemp -d)"
private_dir="$(cd "$private_dir" && pwd -P)"
export TRAJVIZ_OBS_PROMPT_CAPTURE=1
export TRAJVIZ_OBS_PROMPT_CAPTURE_DIR="$private_dir/captures"
deveco /absolute/path/to/project
```

After a response, invoke `obs` with `command: "dashboard"` and open **Captured components**. Inspect composition, captured component content, and capture history; use **Refresh captures** to include newer observations. To stop capture, unset both variables and relaunch DevEco Code. Existing capture files remain local.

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

If the `obs` tool is missing, check the singular `plugin` array, the absolute `dist/index.js` path, the build output, and the full process restart. If runtime setup fails, verify Python/uv and network access, then invoke `doctor` again. DevEco account/model setup belongs to the host and is independent of TrajViz capture. If the host requires product agreements before dispatch, review them with `deveco auth consent`.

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
