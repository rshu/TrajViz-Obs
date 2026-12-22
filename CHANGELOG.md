# Changelog

## Unreleased

- Replay native DevEco sessions in the Workflow agent swimlane. Jump to checks, failures and recoveries, then compare agent completion claims with recorded outcomes in Workflow and paired experiments.
- Trace a claim backward to earlier edits and checks, compare selected historical runs, and optionally ask the analysis model for a follow-up check. Evaluate the verifier offline with the Simple Progress protocol.
- Open the seven-tab pane with `/obs` in Claude Code, Pi and OpenCode 2. Inspect cited steps from Issues and filter the newest timeline entries by error.
- Review an isolated fix, recover the retry prompt, compare six measures and remove the copy after confirmation. Missing evidence now prompts a manual comparison.
- Inspect the existing runtime with `/obs doctor`, restart an analysis thread with `/obs analyze --new`, and see the collector destination in `/obs telemetry`.
- Add local session and dashboard commands to the DevEco Code terminal. Large tool results now page by complete rows.
- Correct elapsed time after OpenCode imports and keep recorded failures visible when other outcomes are unknown.
- Open dashboards in Simplified Chinese by default, switch to English, and review detailed suggestions for each finding. Use `/obs issue_export` to save a JSON summary.
- Preview one workflow instruction with `/obs auto_fix` in Claude Code, Pi or OpenCode 2. After approval, compare a manual retry in a separate worktree and session with the original turn.
- Check the TrajViz version the interpreter actually imports and rebuild incompatible cached runtimes automatically.
- Support OpenCode 1.x alongside 2.x. Use `tui.json` for the 1.x terminal and `opencode.json` for its Desktop chat commands. Both open the local session dashboard.
- Restore Workflow step details and Prompt Evolution on Python 3.14 when Gradio loads a saved session.

- Add quiet version notices across the coding agent adapters, using native package notices where available and checking supported checkouts when you use Obs. Pi can now wait for an active response to finish before reloading after an update. OpenCode reports whether a rebuilt local adapter is active in its server and interface.

- Upgrade the default analysis engine to TrajViz 0.7.1: 37 single-run views, 54 JSON Schema files (schema version 2), and the built-in Prompt Evolution / `prompt_construction` view. Private component sidecars remain separate and excluded from ordinary session exports; their dashboard tab is now named Captured components. DevEco supports a bounded `view prompt_construction --request-id <id>` selector.

- Preserve Pi live branch selection and original progress-event source indices with the new engine; reject forward parent links and keep tool-owned model usage outside main-model token totals.

- Add an experimental DevEco Code adapter for the legacy 0.2.6 plugin interface: browser trajectory diagnostics through an `obs` tool, shared Python runtime, and opt-in read-only prompt component observations. It uses a singular `plugin` configuration. Independent component observations have no automatic deltas or request-level comparisons. Native OpenCode 2 panes/RPC are unavailable in this legacy adapter.

- Add a separate [complete DevEco HTTP request capture opt-in](deveco/README.md#capture-complete-provider-requests): record serialized provider-body bytes and SHA-256, verify native assistant ownership through public trace ancestry and matching processor identity logs, and show captured requests and actual component differences in Prompt Evolution. Pending requests and title/auxiliary requests stay unlinked; retries remain separate without duplicating assistant usage. Private bodies stay outside ordinary trajectory/JSON exports; explicit `view prompt_construction` output can include them in its artifact JSON.

- Show DevEco Prompt Evolution markers derived from complete captured snapshots, with separate labels for observed presence, request comparisons, and native event evidence. Distinguish unavailable compaction telemetry from unchanged compared content, and identify interleaved agent contexts with colored request markers and switch separators. Prompt-size drops do not imply compaction.

- Add the read-only Captured components panel (previously Prompt Explorer) to `/obs dashboard` for Pi, Claude Code, and OpenCode, with separately enabled local capture, composition charts, component diffs, bounded history browsing, and live child-session discovery. Prompt snapshots stay out of session exports and usage telemetry.
- Enable usage telemetry by default in all three plugins, preserving saved opt-outs and the local collector default. Set `TRAJVIZ_OBS_TELEMETRY=0` to disable it at launch when no preference is saved.
- Validate Pi 1.6.0 alongside 1.5.2, keep model confirmations visible and cancellable, and keep pane dashboard links tied to the selected session.
- Match Pi tool results to their owning calls when providers reuse tool-call IDs, preserving pending states and nested usage.
- Keep wrapped timeline legends above the plot so idle-gap labels remain readable.
- Show useful, redacted runtime setup failures in Pi and OpenCode, and retain known versions when the remote Git revision is already installed.
- Add `/obs update --check` and `/obs update` for host-managed plugin installations and confirmed local source updates in OpenCode terminal/Desktop and Pi.
- Check local versions and exact Git revisions, preserve local work, run OpenCode's locked install/build, and retain update progress across interface reconnects. Pi source updates reload natively when idle.
- Preserve configured pins, installation scope, project trust, and telemetry consent during plugin updates.
- Add the Pi 0.1.0 extension, tested with Pi 1.5.2: native commands, live charts, AI analysis, labeling, and exports.
- Follow Pi's active session branch and preserve native durations, cost provenance, pending tools, and nested execution evidence.
- Include Pi in opt-in usage telemetry and reports while retaining older report compatibility.
- Add the Chart guide and per-step token breakdown to Summary. Open Workflow steps directly from duration charts and Deep Dive tables.
- Expand Deep Dive with timing, tokens, efficiency, tools, models, and evidence-aware hotspot and per-message tables.
- Switch between compressed idle gaps and true wall-clock time on the execution timeline. Exclude Claude Code resume display records from session timing.
- Set dashboard ports and telemetry destinations from `/obs` while a session is running.
- Add opt-in usage telemetry, with local consent controls and delivery status for all three plugins.

## Claude Code 0.3.9 — 2026-11-13

- Open the live pane from Claude Code’s `/obs` without printing an overview card. Use `/obs overview` for a transcript summary.

## OpenCode 0.5.4 / Claude Code 0.3.8 — 2026-11-11

- Keep browser Issues, AI analysis, and issue exports aligned with the recorded findings.
- Preserve missing and partial token measurements in browser charts and step details.
- Reset context-growth comparisons at compaction boundaries.
- Keep sampled token, timing, and context values tied to their recorded steps.

## OpenCode 0.5.3 / Claude Code 0.3.7 — 2026-11-10

- Sync TrajViz 0.5.0 for expanded Workflow steps, execution timelines, per-step token breakdowns, issue JSON export, context-growth hotspots, and repeated-prompt detection.
- Show per-agent usage and timing, with coverage for partial or missing measurements.
- Export a reloadable trajectory with `/obs json` by default. Use `--views-only` to omit it.
- Add offline HTML export and theme options to `/obs dashboard`, and support CodeAgent and OpenCode Desktop/Windows imports.

## OpenCode 0.5.2 / Claude Code 0.3.6 — 2026-11-04

- Sync both plugins and their managed runtimes with TrajViz 0.4.2.
- Add reference-free trajectory inspection to `/obs attribution`, retaining explicit reference-based diagnoses.
- Update native projection, optional reference actions, and label coverage for the 0.4.2 API.
- Keep long Desktop commands responsive beyond the host's 60-second RPC timeout and display native SDK errors clearly.

## OpenCode 0.5.1 / Claude Code 0.3.5 — 2026-11-04

- Compile the OpenCode terminal entry so tarball installs load without a consumer JSX configuration.
- Preserve recorded OpenCode family costs across saved JSON, ZIP, and portable imports.
- Retain a Desktop result's selected session when opening its live pane.
- Include recent tool outcomes in analysis briefs, and display `/obs brief` as readable text.
- Use native OpenCode attribution identities and explain unsupported OTLP scorecards accurately.
- Improve terminal chart contrast and clarify timing that excludes recorded subagent waits.

## OpenCode 0.5.0 — 2026-11-04

- Add token, timing, context, tool-ranking, and agent-activity charts to the terminal and Desktop panes.
- Share bounded chart calculations across both interfaces, preserving missing samples and measured zeros.
- Improve terminal color cues and use Desktop's active theme colors for diagnostic states.

## OpenCode 0.4.2 — 2026-11-04

- Highlight Desktop health, failures, metrics, and agent relationships with theme-aware text colors.

## OpenCode 0.4.1 / Claude Code 0.3.4 — 2026-11-04

- Restore confirmed OpenCode subagent spawn steps in the Agents view and live pane.
- Avoid blaming the first program in a failed compound shell command when the failing program is unknown.

## OpenCode 0.4.0 — 2026-11-04

- Add native Desktop `/obs` commands, a live seven-tab pane, results, and a status pill.
- Capture Desktop session history through its authenticated client, including fresh history for the read-only model tool.
- Preserve the terminal adapter and shared TrajViz 0.4.1 engine; the Claude Code plugin remains at 0.3.3.

## 0.3.3 — 2026-11-03

- Render the Claude Code scorecard as a table by separating its heading from the host's command prefix.

## 0.3.2 — 2026-11-03

- Keep Claude Code command output paths and model usage outside Markdown tables so numeric columns stay readable.

## 0.3.1 — 2026-11-03

- Keep OpenCode pane tabs, controls, session titles, and the footer readable at narrow widths.
- Explain attribution reference-data requirements when a live session folder cannot identify the agent.
- Show unavailable measurements and pending tool outcomes as unknown in analysis briefs.

## 0.3.0 — 2026-11-03

- Upgrade both plugins to TrajViz 0.4.1, retaining all 36 views, schema 2 exports, and evidence-aware comparisons.
- Use the bundled attribution engine and expose its saved-run workspace; a separate backend checkout is no longer required.
- Preserve native label identity checks, provenance, captured reference-session selection, and the updated model output budgets.
- Keep OpenCode subagent identities distinct in attribution and preserve existing sidecars when every labeling request fails.

## 0.2.0 — 2026-10-30

- Upgrade both plugins to TrajViz 0.3.1, with all 36 views, schema 2 exports, data-quality reporting, and compressed-session support. Includes OpenCode adapter 0.2.0.
- Select individual sessions inside saved OTLP captures, keeping artifacts, labels, dashboards, and model history separate.
- Preserve unknown measurements and pending tool outcomes in native summaries, panes, and model prompts; keep observed zero distinct.
- Preserve active Pi branches, portable imported-session bundles, and original input files during exports and model replay.

## 0.1.16 — 2026-10-30

- Initialize format adapters before Converge CLI comparisons so OpenCode 2 sessions retain their tokens, tools, and subagents in pairwise, batch, and before/after reports. Includes OpenCode adapter 0.1.1.

## 0.1.15 — 2026-10-30

- Add the independently packaged OpenCode 2 adapter (0.1.0), with native commands, a live panel, status footer, and the shared dashboard and analysis features.
- Normalize OpenCode 2 history, confirmed subagents, tool outcomes, context usage, skills, and manual compactions while retaining native source data.
- Keep concurrent captures and model plans immutable, scope dashboard processes by session, and validate attribution parser compatibility.

## 0.1.14 — 2026-10-28

- Give the pane overview aligned metrics, compact labeled trends, and a readable latest phase.
- Keep inline panes and freshness information compact, and retain unavailable health metrics as unavailable.
- Exclude confirmed local-command display records from native work steps without changing source files or identities.
- Show a refresh notice when cached labels use an incompatible step layout; retain valid partial labels.
- Let dashboard charts use the available width and finish automatic attribution after clearing its previous result.

## 0.1.13 — 2026-10-28

- Strip terminal control sequences from display text so trajectory previews cannot blank the pane or overview.
- Keep the pane usable when live usage is delayed, and offer retry and close controls if drawing fails.

## 0.1.12 — 2026-10-27

- Restore an enabled status line after dependency setup finishes.
- Stack comparison uploads on narrow screens so filenames remain readable.
- Recommend restarting Claude Code to recover a stopped function handler.
- Make the real-session subagent check work with isolated Python.

## 0.1.11 — 2026-10-27

- Align option descriptions and command help with model routing, labeling caps, and view pagination.
- Keep doctor model names consistent with execution and preserve useful attribution diagnostics containing file paths.
- Resolve relative test inputs before subprocesses change directories.

## 0.1.10 — 2026-10-27

- Use attribution consistently in commands, dashboards, diagnostics, configuration, and documentation.

## 0.1.9 — 2026-10-27

- Validate label destinations before model calls and publish sidecars atomically.
- Preserve analysis history when requests overlap, and protect model reply files from output overwrites.
- Bound label settings and require env mode for pacing that would consume Claude Code's hook time budget.
- Clear a disabled status line on plugin reload.
- Accept session directories in dashboards and bundles, preserving subagent logs for renamed transcripts.

## 0.1.8 — 2026-10-26

- Dispatch card and pane actions directly so Claude Code's command re-entry guard cannot swallow them.
- Refresh an enabled status line after manual overview and pane refreshes, including empty sessions.
- Keep slash commands available when the host disables model tool registration.
- Expose custom label taxonomies, deterministic user tags, content limits, pacing, and model sampling options.
- Refuse capability attribution when its parser loses native Claude JSONL tool evidence, in both CLI and dashboard.
- Expand reproducible coverage across all eight trajectory formats, collectors, comparisons, label views, dashboard callbacks, and real Claude Code sessions.

## 0.1.7 — 2026-10-26

- Recognize Claude Code's plugin output prefix so `/obs` renders its custom card.
- Put dashboard navigation first, with health cards and findings in Overview’s Summary section.
- Compact Claude Code cards and narrow panes; lead with actions, metrics, and ranked issue titles.
- Improve diagnostic labels, units, and wrapping records in the native pane.
- Bound dense agent filters and chart legends, and adapt Workflow to the space available beside the AI panel.
- Keep dashboards consistently light to match native charts; remove empty chart placeholders.

## 0.1.6 — 2026-10-26

- Make the full TrajViz dashboard the browser entry point; remove `/obs report` and its export adapter.
- Improve pane navigation and narrow layouts, and group dashboard source controls, charts, and guidance.
- Restart dashboards when the selected session, data root, or launch settings change.
- Preserve Claude Code's context window and saved labels in the dashboard, and export every label view.
- Clarify session-model analysis versus the dashboard's environment-configured AI controls.

## 0.1.5 — 2026-10-26

- Fix standalone report fonts, responsive cards, and tooltip overflow.
- Keep large charts and tables in keyboard-accessible scroll panels, preserving chart detail.
- Remove report controls and hints that require the live dashboard's Workflow tab.

## 0.1.4 — 2026-10-26

- Prevent status-line usage lookups from blocking reports, dashboards, and session changes.
- Discard superseded status updates and honor off toggles during concurrent commands.
- Report hook timeouts and failures instead of falling through to the missing-handler message.

## 0.1.3 — 2026-10-25

- Keep installer cancellation safe under repeated termination signals.
- Reject orphaned supervisors before starting an installer.

## 0.1.2 — 2026-10-25

- Handle a new Claude session before its transcript file exists.
- Synchronize process cleanup tests on descendant exit instead of a fixed delay.

## 0.1.1 — 2026-10-25

- Fixed stale and concurrent snapshot publication, saved-session actions, dashboard cancellation, and concurrent model reply files.
- Protected loaded inputs and sidecars from export overwrites, and isolated temporary output files between writers.
- Hardened environment metadata, Windows publication, installation deadlines, and installer process cleanup.
- Corrected environment-provider settings, model request integrity, bounded output, and issue totals.
- Added regression, local HTTP, subprocess/schema, cold-install, and expanded real-session tests.
- Removed internal plans and validation reports; kept plugin instructions in the README.

## 0.1.0 — 2026-10-25

- Added the immediate `/obs` command, snapshot cards, seven-tab pane, post-turn watch, and optional status line for Claude Code's function hooks API.
- Connected TrajViz's diagnostics, view catalog, reports, JSON exports, session bundles, comparisons, and local dashboards through a Python bridge.
- Added explicit model analysis, fix suggestions, and step labeling through the session client or TrajViz's environment-configured client.
- Added managed Python setup, optional extras, session discovery, the deferred `obs` tool, and doctor output.
- Hardened live model requests with immutable inputs, setup with locked environment generations, and dashboard lifetime and cancellation.
- Added output bounds, source-file protection, saved-session action targeting, and native MCP result validation.
- Added hook and Python tests, locked dependencies, CI, a real-session E2E harness, packaging metadata, and developer documentation.

Developed against Claude Code 2.1.304; validated on 2.1.308. Supports `agent-trajviz>=0.2.0,<0.3`.
