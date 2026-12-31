# TrajViz Obs

[![Checks](https://github.com/rshu/TrajViz-Obs/actions/workflows/checks.yml/badge.svg?branch=main&event=push)](https://github.com/rshu/TrajViz-Obs/actions/workflows/checks.yml)
[![Claude Code supported](https://img.shields.io/badge/Claude_Code-supported-D97757)](#claude-code)
[![Pi supported](https://img.shields.io/badge/Pi-supported-8B5CF6)](#pi)
[![OpenCode 1 and 2 supported](https://img.shields.io/badge/OpenCode_1_%26_2-supported-3B82F6)](#opencode)
[![DevEco Code experimental](https://img.shields.io/badge/DevEco_Code-experimental-2563eb)](#deveco-code-experimental)
[![Claude Code plugin version](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Frshu%2FTrajViz-Obs%2Fmain%2F.claude-plugin%2Fplugin.json&query=%24.version&label=Claude%20plugin&prefix=v&color=blue)](https://github.com/rshu/TrajViz-Obs/blob/main/.claude-plugin/plugin.json)
[![OpenCode plugin version](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Frshu%2FTrajViz-Obs%2Fmain%2Fopencode%2Fpackage.json&query=%24.version&label=OpenCode%20plugin&prefix=v&color=blue)](https://github.com/rshu/TrajViz-Obs/blob/main/opencode/package.json)
[![Pi plugin version](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Frshu%2FTrajViz-Obs%2Fmain%2Fpi%2Fpackage.json&query=%24.version&label=Pi%20plugin&prefix=v&color=blue)](https://github.com/rshu/TrajViz-Obs/blob/main/pi/package.json)
[![License](https://img.shields.io/github/license/rshu/TrajViz-Obs)](LICENSE)

Use [TrajViz](https://github.com/rshu/TrajViz) to inspect coding sessions in Claude Code, OpenCode, Pi, and DevEco Code. Run `/obs` for session health and `/obs dashboard` to explore individual steps, tools, subagents, and prompts. In DevEco Code, use `/obs-dashboard` for the browser dashboard.

[简体中文使用指南](README.zh-CN.md)

## Install

Install [uv](https://docs.astral.sh/uv/) or **Python 3.11+ with `venv` and `pip`**. The first diagnostic and first dashboard launch download their dependencies into a private runtime.

### Claude Code

In Claude Code with [mods](https://code.claude.com/docs/en/plugins/mods/overview) and process execution enabled, run the following command. Tested on **2.1.345**.

```text
/plugin install trajviz-obs --marketplace rshu/TrajViz-Obs
```

Confirm the marketplace and installation scope, then restart Claude Code or run `/reload-plugins`. Run `/obs help` to verify the plugin loaded.

### OpenCode

Check `opencode --version` for the terminal and **About OpenCode** for Desktop. They can differ. Build once for both with Git and [Bun](https://bun.sh) **1.3.0+**. If you already cloned the repository, run the last three commands in its `opencode` directory.

```sh
git clone https://github.com/rshu/TrajViz-Obs.git
cd TrajViz-Obs/opencode
bun install --frozen-lockfile
bun run build
pwd
```

On macOS or Linux, edit the file below in `~/.config/opencode/`. Replace `/path/to/opencode` with the **absolute directory printed by `pwd`**. Append to existing arrays and keep the checkout in place. If you use `opencode.jsonc`, edit it instead of creating `opencode.json`.

| Interface | File | Example entry for a new file |
| --- | --- | --- |
| [1.x terminal](opencode/README.md#opencode-1-terminal) | `tui.json` | `{"plugin":["/path/to/opencode/dist/tui-v1.js"]}` |
| [1.x Desktop](opencode/README.md#opencode-1-desktop) | `opencode.json` | `{"plugin":["/path/to/opencode/dist/desktop-v1.js"]}` |
| [2.x terminal and Desktop 2.6.5](opencode/README.md#opencode-2-terminal-and-desktop) | `opencode.json` | `{"plugins":["/path/to/opencode"]}` |
| [Desktop 2.3.2 (Electron)](opencode/README.md#opencode-2-terminal-and-desktop) | `opencode.json` | `{"plugins":["/path/to/opencode","/path/to/opencode/dist"]}` |

**Running both versions?** [Use separate configuration directories](opencode/README.md#running-both-versions). Version 1 loads individual files with `plugin`. Version 2 loads the directory with `plugins`.

- **1.x** — Restart the terminal or fully quit and reopen Desktop. Check the slash picker for **TrajViz Obs**. Desktop requires the built-in local server and passes each result through your chat model. Each command adds a turn and may incur charges.
- **2.x terminal** — Close the terminal UI, run `opencode service restart`, then start `opencode` in your project.
- **2.x Desktop** — Quit Desktop and [restart its managed server](opencode/README.md#opencode-desktop) with the matching Desktop CLI. Reopen Desktop and enable **TrajViz Obs** in **Settings → Extensions → Plugins**. Desktop 2.6.5 may ask you to approve `server-write` for plugin commands and session forks.

After an assistant response, try `/obs` and `/obs dashboard`. See the [OpenCode guide](opencode/README.md) for tested versions, project settings, and remote servers.

### DevEco Code (experimental)

Build the **DevEco Code 0.2.6** adapter with Git and Bun **1.3.0+**. If you already cloned the repository, start in its `deveco` directory and skip the first two commands.

```sh
git clone https://github.com/rshu/TrajViz-Obs.git
cd TrajViz-Obs/deveco
bun install --frozen-lockfile
bun run build
pwd
```

Add the terminal plugin to `~/.config/deveco/tui.json`. Use the absolute path from `pwd` and preserve any existing plugins.

```json
{
  "plugin": ["file:///absolute/path/TrajViz-Obs/deveco/dist/tui.js"]
}
```

Restart DevEco Code and complete a response. Run `/obs` for an overview, `/obs-issues` for ranked findings or `/obs-dashboard` to open the dashboard. Use `/obs-dashboard-stop` to close it. These commands run locally. See `/obs-help` for all commands and the [DevEco Code guide](deveco/README.md) for the agent tool and private request capture.

### Pi

Requires [Pi](https://pi.dev/), **Node.js 22.19+**, npm, and Git. Tested on **Pi 1.5.2 and 1.6.0**. Install the plugin for your user account, then start Pi in your project.

```sh
pi install git:github.com/rshu/TrajViz-Obs
cd /path/to/project
pi
```

If Pi is already running, restart it or run `/reload`. Run `/obs help` to verify installation. For one project only, use `pi install --local git:github.com/rshu/TrajViz-Obs` from that project and approve Pi's project-settings trust prompt.

See the [Pi guide](pi/README.md) for installing Pi itself, provider setup, configuration, updates, and removal.

## Updates and removal

In Claude Code, Pi, the OpenCode 1 terminal, or OpenCode 2, use `/obs update --check` to compare versions without making changes. Finish active tasks, then run `/obs update` to review and confirm. Settings and telemetry preferences are preserved.

| Host | How to load the update | How to remove the plugin |
| --- | --- | --- |
| Claude Code | In the terminal, press **y** to approve or **Esc** to cancel. Cancel is the default. If Obs changes, Claude Code requests a reload of all plugins when idle. | Run `claude plugin uninstall trajviz-obs@trajviz-obs --scope user` in your shell and reload. Match the installation scope. |
| [OpenCode 1](opencode/README.md#update-or-remove) | Run the commands **in the terminal** to rebuild both interfaces, then restart each. Desktop-only installs require a manual rebuild. | Remove the corresponding file from `plugin` and restart. |
| [OpenCode 2](opencode/README.md#update-or-remove) | Update in the terminal or Desktop. Approve the updated Desktop plugin if prompted, then verify with `/obs update --check`. | Remove the Obs entries from `plugins` and restart the server and interface. |
| [Pi](pi/README.md#update-or-remove) | Pi reloads when idle. Run `/reload` in other sessions sharing the installation. | Run `pi remove git:github.com/rshu/TrajViz-Obs` and reload. Add `--local` for project installs. |
| [DevEco Code](deveco/README.md#update-remove-or-troubleshoot) | With the optional TUI entry, use `/obs-update-check` and `/obs-update`, then restart. | Remove the adapter entries and restart. |

Automatic updates of local OpenCode and Pi checkouts require a clean official checkout on `main` tracking `origin/main`. Explicit pins stay pinned. If an update remains available, Obs can remind you after a week. To disable version notices, set `TRAJVIZ_OBS_UPDATE_NOTICES=0` in the host or server launch environment.

<details>
<summary>Updating older Claude Code and Pi installations</summary>

If Claude Code lacks `/obs update`, run these commands in your project, then run `/reload-plugins`.

```sh
claude plugin marketplace update trajviz-obs
claude plugin update trajviz-obs@trajviz-obs
```

Use `--scope user`, `--scope project`, or `--scope local` to select a specific installation. An administrator must update managed installs.

For a Pi Git install, run `pi update git:github.com/rshu/TrajViz-Obs`, then restart Pi or run `/reload`.

</details>

## Use

After the first assistant response, run `/obs`. First use shows setup progress while Obs prepares its private Python environment.

Switch the current agent interface with `/obs language zh-CN` or `/obs language en`. In DevEco Code, use `/obs-language` to toggle. The browser dashboard has its own language switch.

In Claude Code, Pi and the OpenCode terminals, **Overview** starts with one finding and a suggested next step. Press **e** to inspect the evidence, **3** for all issues or **f** for detailed metrics and trends. Press **?** for shortcuts on the current tab.

OpenCode 1 also offers a sidebar with `/obs pane`. In Pi, `/obs overview` pins a summary above the editor until `/obs pane close` or `/obs`.

In **OpenCode Desktop 2.6.5**, expand **Health** to see individual checks. In **Issues**, open **Details** to inspect a step, ask AI or preview a fix. With the panel focused, press **?** for shortcuts or **/** to enter a command.

| In the focused terminal pane | Keys |
| --- | --- |
| Switch tabs | **1–7** or **Tab / Shift+Tab** |
| Inspect a peak in Overview → Activity | **t** for the slowest step, **u** for the most tokens in one step |
| Inspect a step in Issues or Patterns | **[** / **]** select a cited step, **e** opens it, **b** goes back |
| Open the full Tools or Agents view | **v** |
| Explore Timeline | **e** toggles errors only, **t** opens all steps in order |
| Scroll | **j/k**, **↑/↓**, **PgUp/PgDn**, **Home/End** |
| Refresh, toggle watch, open dashboard | **r**, **w**, **d** |
| Expand or restore | **f**. In Pi, **z** hides the controls. |
| Return to the live session | **0** |
| Return to the prompt, close the pane | **Esc**, **x** |

On **3 · Issues**, use **j/k** to select a finding, **i** to ask AI about it and **a** to preview an eligible change. OpenCode 1 offers manual guidance. If you know the step number, enter `/obs step N`.

**4 · Patterns** and `/obs patterns` highlight repeated behavior and unusual jumps in time, tokens or cost. Each finding shows the evidence, the steps to inspect and what to check next. For raw step rankings, use `/obs view hotspots`.

In paged results, **b/n** move backward and forward. Press **c** to copy the result when available. Claude Code uses **o/n** for older and newer steps in the recent Timeline. Its fullscreen view reserves Tab for controls, so use **1–7** there.

For **OpenCode 1 Desktop**, use the [shorter chat command list](opencode/README.md#opencode-1-desktop). For **DevEco Code**, see [native commands](deveco/README.md#inspect-a-session). The other interfaces support these commands.

| Task | Command |
| --- | --- |
| Inspect diagnostics | `/obs issues`, `/obs patterns`, `/obs agents`, `/obs view` |
| Inspect any recorded step, starting at 0 | `/obs step N` |
| Export issues and fix suggestions | `/obs issue_export` or `/obs issue_export -o review.json` |
| Inspect recorded workflow evidence | `/obs attribution` |
| Open or close the live pane | `/obs pane`, `/obs pane close` |
| Open the browser dashboard | `/obs dashboard` |
| Check or update the plugin | `/obs update --check`, `/obs update` |
| Export data | `/obs json`, `/obs bundle`, `/obs dashboard --html session.html` |
| Compare runs | `/obs compare <id>`, `/obs scorecard <id> [more IDs]`, `/obs converge` |
| Ask for analysis or fixes | `/obs analyze [question]`, `/obs fixes` |
| Label steps by phase and action | `/obs label --max-steps 20` |
| See quick help, a topic or all commands | `/obs help`, `/obs help view`, `/obs help all` |

Find a run with `/obs sessions 20`. Use `/obs issues --session <id|prefix|path>` for a one-time look or `/obs pane --session <id>` to follow it in the pane. Press **0** to return to live. In Claude Code, the status line and agent tool stay on the current session.

Both `/obs compare` and `/obs scorecard` use the first named run as the baseline. Add `--reverse` to use the current session instead. To compare two saved runs, use `/obs scorecard <id1> <id2> --no-self`. See `/obs help scorecard` for label order.

In Pi and both OpenCode terminals, press **c** on an AI result to copy it or **l** in the pane to reopen the last result. OpenCode Desktop 2.6.5 offers **Copy result** and **Last result**. You can also run `/obs last` in these interfaces. Reopening never calls a model.

All four adapters use TrajViz **0.7.1** by default, with **37 views** and **54 JSON schemas**. Use `/obs view data_quality` to inspect missing measurements and `/obs view prompt_construction request_id=<id>` to inspect a prompt. DevEco uses `view prompt_construction --request-id <id>`.

The status line appears after your first snapshot. It flags errors in the latest turn and context above 80%. The error count covers the session. A `~` marks an estimate. Claude Code reports its live cost estimate, which can reset when you resume a session.

Use `/obs statusline off` to hide the summary or `/obs statusline on` to bring it back. `/obs watch off` stops automatic pane refreshes.

<details>
<summary>Saved imports and exports</summary>

Imports include CodeAgent session exports, OpenCode Desktop and Windows exports, Codex, Pi, and compressed DeepSeek sessions. JSON view exports use schema version **2**.

Saved OTLP captures can contain several sessions. List them with `/obs sessions --session /path/to/capture`, then open one with `/obs overview --session /path/to/capture --session-id <id>`. JSON, JSONL, bundle manifests, directories, and ZIP captures are supported. Importing a file leaves live telemetry settings unchanged.

`/obs json` exports the selected session as a reloadable `trajectory.json` alongside its views. Use `--views-only` with a fresh output directory to omit the trajectory. `/obs bundle` preserves a complete OTLP capture, including its other sessions.

</details>

### Review and fix issues

**3 · Issues**, `/obs issues` and `/obs issue_export` use the same issue numbers for a given snapshot. The export saves step numbers and bilingual suggestions in `issues.json` without raw prompts or tool output. Use `-o` to choose a file. The dashboard’s JSON download includes evidence, so keep it private.

In **Claude Code, Pi or OpenCode 2**, try one instruction without changing your original checkout.

1. Select an `[auto-fix]` finding and press **a** or choose **Preview fix**. Use the issue number, for example `/obs auto_fix #3` or `/obs auto_fix --issue 3`. With several eligible issues, `/obs auto_fix` lists the choices. Review the cited step and proposed line. The preview warns if missing evidence or attachments prevent an automatic comparison. With local edits, copy the line or set your edits aside and preview again.
2. After reviewing the change, choose **Apply fix** or press **y**. Press **Esc** or **n** to cancel. A manual approval command expires after 15 minutes. Obs forks the session and adds one line to `CLAUDE.md` or `AGENTS.md` in a detached worktree under `~/.trajviz-obs/worktrees/`.
3. Run the full command after `Next:` on the agent’s machine to enter the copy and resume the fork. For an automatic comparison, use `/obs auto_fix --retry` to view the original prompt, then submit it unchanged with the same model. If you mistype it, retry again.
4. Run `/obs auto_fix --finish` to compare flagged steps, tool calls, errors, largest output, tokens and elapsed step time. Check the task result before copying the suggested line back. Obs never commits or merges.
5. Close the fork. In the original session, run `/obs auto_fix cleanup` and review the confirmation command. If you have several copies, select one first. Cleanup stops if it finds other work, including ignored files.

### Browser dashboard

The dashboard opens in Simplified Chinese. Use **EN | 中** to switch languages and **☾ Dark / ☀ Light** to switch themes (or launch with `--dark`); your browser remembers both selections for that dashboard address. The compact header keeps the loaded session pill, **Export HTML**, **⚙ Settings**, theme, and language controls reachable from every tab.

- **Overview → Summary** opens the top finding. Select a step to see the evidence, expand **Detailed fix suggestions** to see what to change and verify, or choose **Analyze issue with AI** (confirmed inline before sending excerpts to the configured model). On narrow screens, **Metric details** reveals the full breakdown.
- **Chart guide** explains the charts. Click a token bar or use the keyboard-accessible **Inspect step tokens** picker for its breakdown, click a duration bar to jump to the step, and use the agent filter above multi-agent charts to isolate any agent. Choose **True wall-clock** below the timeline to include idle time.
- **Overview → Deep Dive** shows timing, token, efficiency, tool, and model metrics. Click a step number in the latency, token-load, lowest cache-read, context-growth, or Per-Message Diagnostics tables to open it in **Workflow**.
- **Patterns** ranks up to six findings. Click a step number to inspect it in Workflow, or expand the collapsible tables (labeled with item counts) for the underlying observations.
- **Workflow** offers **Cards** for scanning, **Expanded** for full step content, `j`/`k` step navigation, and one-click **Reset filters** (clearing both chips and search). In [DevEco traces](deveco/README.md#follow-an-agent-call-in-workflow), select a delegation under **Step into** and use **Step out** to return to its exact call. **Mark step** saves your place.
- **Prompt Evolution** shows how a prompt changes between steps. Transcript-based estimates are labeled separately from recorded requests.

Standalone HTML exports (`--html` or **Export HTML**) include a sticky bilingual section bar, **EN | 中** switching, and full Light/Dark styling. The selected session and cached labels load automatically. Run `/obs dashboard stop` when done. In OpenCode, use the stop command shown when the dashboard starts to target a saved session.

## Demo

Terminal images are rendered from recorded output. The dashboard Summary uses a demo fixture with a ranked issue. The other images use controlled coding sessions.

**Claude Code: live pane**

![Claude Code live pane beside the conversation in light mode, showing accent navigation, context and cache line gauges, framed issue callout with quick actions, trend sparklines, and phase ribbon](assets/demo-terminal-light.png)

**OpenCode 2 terminal: live panel overview**

![OpenCode 2 terminal live panel in light mode with rounded section frames, issue count badge, top issue actions, context and cache line gauges, health checks, KPI metrics, and terminal charts](assets/demo-opencode-overview-light.png)

**OpenCode 2 terminal: Agents tab**

![OpenCode 2 Agents tab in light mode with framed agent activity swimlane, left-accent agent cards, subagent spawn step link, and per-agent steps, tokens, tools, and duration](assets/demo-opencode-agents-light.png)

**OpenCode 2 Desktop (Electron) · metrics and charts**

![OpenCode 2 Electron Desktop pane in light mode with top issue actions, collapsible health summary, KPI cards, token/timing/context charts, and command bar](assets/demo-opencode-desktop-light.png)

**Pi: native pane overview**

![Pi native pane in light mode with embedded-title frame, seven tabs with issue count badge, framed issue callout, KPI grid, health line gauges, trend sparklines, and pinned footer](assets/demo-pi-overview-light.jpg)

**Browser dashboard: Summary (light mode)**

![Summary in light mode with the persistent header, session pill, KPI strip, ranked finding, and Analyze issue with AI button](assets/demo-dashboard-light.png)

**Browser dashboard: Deep Dive (light mode)**

![Deep Dive in light mode with metric cards and clickable step links in the latency hotspot table](assets/demo-dashboard-deep-dive-light.png)

**Browser dashboard: Workflow (dark mode)**

![Workflow in dark mode with role and feature filter chips, step table of contents, cards, and step detail panel](assets/demo-dashboard-workflow-dark.png)

**Browser dashboard: Prompt Evolution (dark mode)**

![Prompt Evolution in dark mode showing observed prompt tokens, estimated visible-content composition, and workflow boundaries](assets/demo-dashboard-prompt-evolution-dark.png)

## Configure

In Claude Code, use `/plugin configure trajviz-obs@trajviz-obs` or `/config` for plugin options. Model features default to `llm=session`, using Claude Code's client: `analysisModel=sonnet` for analysis and fixes, and `labelModel=haiku` for labeling. Set either model option to `session` to follow the main conversation's model.

OpenCode 2 and Pi default to the host’s selected model. The OpenCode 1 terminal requires `llm=env` for analysis, fixes, and labeling. See [OpenCode options](opencode/README.md#options) and [Pi settings](pi/README.md#configure).

In Claude Code, Pi, the OpenCode 1 terminal, or OpenCode 2, run `/obs dashboard port` to see the default port or `/obs dashboard port 7863` to save a new one during a session. The change applies the next time you run `/obs dashboard`. Use `auto` for automatic selection or `default` to restore the `dashboardPort` plugin option (`0` means automatic). `/obs dashboard --port N` overrides the default for one launch.

<details>
<summary>Use an external model provider</summary>

Set `llm=env` and add these values to the host/server launch environment or the project's `.env`. Existing launch values take precedence; `.env` loading applies to `ANALYZE_*` and `LABEL_*` settings:

```dotenv
ANALYZE_BASE_URL=https://provider.example/v1
ANALYZE_API_KEY=your-api-key
ANALYZE_MODEL=your-model
```

Labeling uses `LABEL_BASE_URL`, `LABEL_API_KEY`, and `LABEL_MODEL`, falling back to the analysis settings. Set `ANALYZE_PROVIDER` or `LABEL_PROVIDER` to `openai` (default) or `anthropic` to match the endpoint. In this mode, the environment model settings replace `analysisModel` and `labelModel`.

</details>

<details>
<summary>Inspection and attribution</summary>

`/obs attribution` inspects recorded findings, file and test activity, and recovery evidence without reference data or model calls. For a reference-based failure diagnosis, use `/obs attribution --reference-root /path/to/reference-data`, with `--agent NAME` or `--instance ID` to select the target. The reference data must include the task's reference patch and test outcome; the dashboard also provides reference overrides.

To use a default reference folder, set `TRAJVIZ_REFERENCE_ROOT` before starting the host/server, then pass `--agent NAME` or `--instance ID` to select reference diagnosis. Verdicts require the matching canonical session; missing reference evidence produces an explanation instead of capability blame.

The **Attribution workspace** opens saved results, evidence graphs, and reports. Its evaluation settings and operations run only when explicitly selected. For OpenCode subagent reference diagnoses, use `/obs attribution` with matching reference options.

</details>

## Data and model use

Diagnostics and exports are computed locally. OpenCode 1 Desktop sends a short summary, status, local link or abbreviated export path through your chat model. DevEco’s native terminal commands run locally. Its optional agent tool uses the host model. `/obs analyze`, `/obs fixes`, and `/obs label` send redacted prompts to a model and may incur usage charges. They show a call plan first. Interactive sessions ask before more than four calls. Labeling defaults to at most 50 steps.

`/obs analyze` shows the turn number in the session’s saved analysis thread. Start over with `/obs analyze --new <question>` or `--reset`. The old thread stays until the new answer arrives. Use `/obs analyze --once <question>` to skip the saved thread. Pane questions use `--once`.

The call plan shows the model and estimated input. Results include measured usage when the provider reports it. Default labels load in `/obs dashboard`. Run the displayed `/obs labels "<path>"` command for a phase summary.

In the live `/obs dashboard`, go to **Overview → Summary → Issues** and choose **Analyze issue with AI** on a finding to send a focused question to the analysis panel. Saved HTML exports are for offline review.

The dashboard's AI analysis panel has its own **Settings**, independently of `llm`. Environment values provide defaults. Keys stay in the current dashboard session, and remembered details exclude keys. Choose **Analyze trajectory** for a full review or enter your own question. Opening the panel makes no model call. **Test API key** sends a small request without trajectory data.

Exports and cached analysis contain session data and stay on the host unless shared. Plugin dashboards bind to `127.0.0.1` and stop on request or plugin unload. For a remote dashboard with authentication, run the standalone TrajViz CLI with `TRAJVIZ_AUTH` and upload an exported trajectory. [Standalone dashboard options](https://github.com/rshu/TrajViz/blob/v0.7.1/README.md#quickstart)

[Captured components](PROMPT_CAPTURE.md) is a separate, read-only opt-in for Claude Code, Pi, OpenCode 2, and DevEco Code. These private records stay out of ordinary exports and Prompt Evolution.

DevEco’s optional [complete HTTP request capture](deveco/README.md#capture-complete-provider-requests) supplies actual provider requests to Prompt Evolution. Captured bodies stay out of ordinary exports and usage telemetry, but an explicit `view prompt_construction` result can include one. Review files before sharing.

### Compare paired prompt experiments

Open **Comparison → Paired A/B experiments** and upload a study JSON. Pick a pair to compare grades, test counts, token use, elapsed time, requests, and cost. **Inspect prompt and responses** shows the available evidence. For agent runs, the comparison aligns actions and keeps unmatched steps visible.

<details>
<summary>Load a study directory or create a portable JSON file</summary>

Run this command from the checkout to open an existing Prompt Evolution study directory.

```sh
uv run --project bridge python bridge/trajviz_obs_cli.py dashboard --ab-study /path/to/model-study
```

The results directory contains `request-results.json` and `agent-results.json`. When present, `private-trial-evidence.tar.gz` supplies archived prompts, replies, and native trajectory records. The prompt diff identifies the recorded boundary as submitted task text or archived request messages. The browser labels unavailable evidence explicitly.

To upload the study through the dashboard, create a portable JSON file.

```sh
uv run --project bridge python bridge/trajviz_obs_cli.py ab-study \
  --source /path/to/model-study --output /local/path/paired-study.json
```

Keep the portable JSON private when it includes archived prompts, responses, or tool details.

For studies that track downstream effects, each arm can record `source`, `behavior`, `build`, `launch`, and `interaction` under `downstream`. Set each stage's `status` to `observed`, `pass`, `fail`, `blocked`, or `not_run`, and use `detail` and `detail_zh` for brief observations. Use operation `model` when the model changes and the prompt stays fixed.

</details>

### Usage telemetry

Claude Code, OpenCode and Pi enable usage telemetry by default and respect saved opt-outs. The default collector is local (`127.0.0.1:8765`). Without a running collector, events stay queued on the host. For OpenCode 2, that’s the connected server. DevEco Code collects no usage telemetry.

Run `/obs telemetry` to check the destination, fields and queue. Use `/obs disable_telemetry` to stop recording and pause uploads or `/obs enable_telemetry` to resume. Prompts, transcripts, paths and command arguments stay out of usage events. See [collector settings and reports](telemetry/README.md).

## Troubleshooting and limits

In Claude Code, Pi, the OpenCode 1 terminal, or OpenCode 2, run `/obs doctor` to check the existing runtime without installing packages. **Core** shows whether analysis can run. **Optional** lists features you can enable later. Run `/obs setup` if the runtime needs installation or repair.

If `/obs` is missing in Claude Code, check its debug log for disabled function hooks or an API mismatch. For the other hosts, follow the [OpenCode restart and verification steps](opencode/README.md#install) or [Pi installation steps](pi/README.md#install).

After an update, reload the plugin or restart the agent server. Run `/obs` (the `obs` tool in DevEco) to check the installed TrajViz version and rebuild an incompatible runtime automatically. If a custom `trajvizSource` blocks the upgrade, remove it and reload. You can keep your cache and session data.

If the dashboard is empty, run `/obs bundle` in the terminal and load its ZIP manually. Over SSH, forward the displayed port and set `openBrowser=false` to disable browser opening.

In a WebIDE, open the private forwarded URL, such as `https://ide.example.com/proxy/7860/`, using the displayed port. The dashboard assumes `/proxy/<port>/` for non-local hosts unless you set `GRADIO_ROOT_PATH`.

If the gateway hides the original host, set `TRAJVIZ_DASHBOARD_PROXY_ORIGIN=https://ide.example.com` on the server or put just the origin in `~/.config/trajviz-obs/dashboard-proxy-origin` (file takes precedence). Clear the override for direct or SSH access. Restart the dashboard after changes.

- Timing uses native host durations when available and recorded timestamps otherwise; workflow-spawned work and subagent finish times may be incomplete.
- Operation-based OTLP captures support observed metrics and inspection; transcript alignment and reference-based capability diagnosis require supported native transcripts.
- Imported sessions require manual refresh after their inputs change. Claude Code files above **32 MiB** also require manual refresh. OpenCode has [live-capture limits](opencode/README.md#options).
- The dashboard and issue export cover the first **2,000 steps**. Auto-fix stops if the issue report is truncated. Use `/obs step N` to inspect a later step or `/obs json --with-trajectory` to export the full parsed trajectory.
- Real-session validation covers **macOS**. Linux and Windows still need platform-specific end-to-end testing.

## Development

```sh
git clone https://github.com/rshu/TrajViz-Obs.git
cd TrajViz-Obs
claude --plugin-dir .
```

Load the local plugin once to generate Claude Code's API declarations. The following development checks require uv, Node.js, and TypeScript 5.4+:

```sh
uv sync --project bridge --locked --extra dev
bridge/.venv/bin/python scripts/check.py
```

For adapter checks, see [OpenCode development](opencode/README.md#development), [Pi development](pi/README.md#development), or [DevEco Code development](deveco/README.md#development). These checks make no external model calls. For real-session testing, see `python3 scripts/e2e.py --help`; it uses your Claude Code account and incurs model usage. Keep test output outside the repository.

MIT licensed. TrajViz is a separate MIT-licensed project; this plugin is not an Anthropic product.
