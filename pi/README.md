# TrajViz Obs for Pi

Inspect a running Pi session with local diagnostics, colored terminal charts, and the [TrajViz](https://github.com/rshu/TrajViz) browser dashboard. The default analysis engine is TrajViz **0.7.1**. Earlier live-host validation covered **Pi 1.5.2 and 1.6.0** with TrajViz **0.5.1**.

## Install

Requires **Node.js 22.19+** with npm, Git, and either [uv](https://docs.astral.sh/uv/) or **Python 3.11+ with `venv` and `pip`**. Check Node with `node --version`.

Install or update [Pi](https://pi.dev/):

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.6.0
```

Install the extension for your user account:

```sh
pi install git:github.com/rshu/TrajViz-Obs
```

For one project only, run `pi install --local git:github.com/rshu/TrajViz-Obs` from that project instead.

Start Pi in the project you want to observe:

```sh
cd /path/to/project
pi
```

If Pi is already running, restart it or run `/reload`. For a project installation, approve Pi's project-settings trust prompt when it appears.

For a first-time Pi setup, use `/login` to connect your provider and `/model` to choose a model, or use your existing provider credentials. Complete a task, then run these commands one at a time:

```text
/obs
/obs dashboard
```

Use `/obs help` for a quick start, `/obs help <command>` for options or `/obs help all` for the full list. `/obs doctor` checks the existing runtime without installing packages. The first analysis shows progress as it creates the private environment, installs TrajViz and verifies the runtime. Opening a dashboard adds its dependencies automatically. First-time setup requires network access. Diagnostics run locally without a model call.

For a local checkout, use `pi install /absolute/path/to/TrajViz-Obs`. Keep the checkout in place; source installs need no build.

### Update or remove

For project installations, run update and removal commands from that project after approving its settings in Pi. Pi announces managed package updates on startup. For local checkouts, Obs checks at most daily during interactive use and can remind you after a week if the update is still available. Set `TRAJVIZ_OBS_UPDATE_NOTICES=0` to turn off Obs notices.

Run `/obs update --check` to inspect this plugin’s installation and available revision. Local source checkouts also show the installed and available versions. Wait for Pi to finish its task, then run `/obs update`. Review the update and confirm. Pi uses its package manager for managed Git installations and fast-forwards local source checkouts to the reviewed revision. Local updates require a clean official checkout on `main` tracking `origin/main`; no Bun build is needed for Pi source installations.

Pi reloads its extensions after the update when the session is idle, including after work that started during the update. If automatic reload cannot finish, run `/reload` after current work ends. Other sessions using the checkout also need `/reload`. Explicit refs, local changes, custom branches, linked worktrees, built local packages, and ambiguous registrations require manual attention. Failed remote checks show the available revision or version as unknown.

If an older plugin does not recognize `/obs update`, run `pi update git:github.com/rshu/TrajViz-Obs` for its managed Git installation, then restart Pi or run `/reload`. Use that native command to repair an incomplete managed update. For a local checkout, run `git pull --ff-only` in the checkout instead; a failed local update reports its repair state under `.git/trajviz-obs-update`.

To remove the Git installation, run `pi remove git:github.com/rshu/TrajViz-Obs`; for a local checkout, pass its path instead. Add `--local` when removing a project installation, then restart Pi or run `/reload`.

## Use

`/obs` and `/obs pane` open a dismissible overlay with **Overview, Tools, Issues, Patterns, Agents, Context, and Timeline**.

| Task | Command |
| --- | --- |
| Inspect diagnostics | `/obs issues`, `/obs agents`, `/obs context`, `/obs view` |
| Inspect recorded workflow evidence | `/obs attribution` |
| Open the browser dashboard | `/obs dashboard`; stop with `/obs dashboard stop` |
| Save findings and see numbered issues | `/obs issue_export [-o review.json]` marks eligible issues with `[auto-fix]`. |
| Preview an isolated fix | [`/obs auto_fix [--issue N]`](../README.md#review-and-fix-issues) works even with uncommitted changes. |
| Check the fix | Repeat the same prompt in the fork. The overview, dashboard and issue export compare the two turns automatically. |
| Export data | `/obs json`, `/obs bundle`, `/obs collect pi session.jsonl` |
| Save offline HTML | `/obs dashboard --html session.html` |
| Compare sessions | `/obs compare <id-or-path>`, `/obs scorecard <id> [more IDs]`, `/obs converge` |
| Inspect a step or reopen the previous result | `/obs step N`, `/obs last` |
| Pin or remove a compact editor summary | `/obs overview`, `/obs pane close` |
| Ask for analysis or fixes | `/obs analyze [question]`, `/obs fixes` |
| Label steps | `/obs label --max-steps 20` or `/obs help label` for all options |
| List this project's saved sessions | `/obs sessions 20` |
| Check setup | `/obs doctor`, `/obs setup` |
| Check or install plugin updates | `/obs update --check`, `/obs update` |
| List every command and option | `/obs help all` |
| Switch the interface language | `/obs language zh-CN` for Simplified Chinese or `/obs language en` for English |

On **3 · Issues**, use **j/k** to select a finding, **i** for one-off AI fix suggestions, and **a** to preview an eligible fix. On **Issues** and **4 · Patterns**, use **[** or **]** to change the cited step and **e** to inspect it. Your selection survives tab changes. On **7 · Timeline**, press **e** for errors only, **t** for the full timeline, or **g**, a step number and **Enter** to inspect a step.

| Pane action | Keys |
| --- | --- |
| Show or hide shortcuts for this tab | **?** |
| Switch tabs | **1–7** or **Tab / Shift+Tab**. **← / →** change citations when there are several and switch tabs otherwise. |
| Scroll | **↑ / ↓**, **j/k** outside issue selection, **PgUp / PgDn**, **Home / End** |
| Refresh, toggle watch, open dashboard | **r**, **w**, **d** |
| Inspect the slowest or most token-intensive sampled step on Overview | **t** for time, **u** for tokens |
| Inspect data quality or rankings | **q** for data quality on Overview or Patterns, **h** for hotspots on Patterns, **v** for full tool or agent activity on the matching tab |
| Show detailed metrics and trends or return to the summary | **f** |
| Hide or show controls | **z** |
| Return from a saved run to the live session | **0** |
| Return to the prompt, close the pane | **Esc** to hide and resume with `/obs pane`, **x** to close |

In step or dashboard results opened from the pane, **b Back** returns to your selection. On paginated results, **b/n** move between pages. Press **c** to copy a result or dashboard URL. While the pane shows **c Cancel**, that key stops the pending load or refresh.

In confirmations, **y** approves, **Enter** reviews and prompts for another **Enter** to approve, and **Esc/n** cancels. During a command, **Esc** cancels work in the progress panel. RPC clients can use `/obs cancel`. Once a plugin update starts applying, let it finish.

To apply a fix, use a clean checkout and a saved, idle Pi session. Review the proposed instruction and confirm. Pi forks the session and adds one line to `AGENTS.md` in a separate worktree. Press **c** to copy the launch command, then run it in a terminal.

In the fork, run `/obs auto_fix --retry`. Choose **Draft** to put the original prompt in an empty editor. Review and send it unchanged. Run `/obs auto_fix --finish` to compare results. Close the fork and run `/obs auto_fix cleanup` in the original session to review removal.

The first snapshot enables a live footer with context, cost and errors. Watch refreshes the widget and overlay after turns and tree navigation. `/obs watch off` stops automatic refreshes. `/obs statusline off` removes the footer summary. The browser dashboard loads the latest private capture when you press **Load** or reload its page; rerunning `/obs dashboard` also loads the latest capture.

Add `--session <id|prefix|path>` to inspect another session, for example `/obs pane --session "/path/to/session.jsonl"`. Imported captures also support `--session-id <id>`. While a saved pane or summary is open, live updates pause and the live footer hides. **Esc** keeps your selection for `/obs pane`. **x** or `/obs pane close` releases it and restores the live footer if enabled. Run `/obs` for a fresh reading of the current session.

Active-tree navigation and unsaved sessions use Pi's in-memory state, so abandoned branches do not inflate the selected run's metrics. A Pi collection retains the complete tree and active selection. Forks include their inherited branch history and elapsed time covers the displayed steps.

AI commands use Pi’s selected model and authentication by default. They estimate input tokens before running, ask before more than four calls and show reported usage afterward. Requests can incur model charges.

Both `/obs compare` and `/obs scorecard` use the first named run as the baseline. Use `--reverse` for the current run or `/obs scorecard A B --no-self` to compare two saved sessions. With `--labels`, name the current session first unless you excluded it, then list the saved sessions in command order.

`/obs analyze` shows the turn number. Use `--new` or `--reset` to start over, or `--once` to leave the saved thread untouched. Press **c** to copy the answer, fixes or phase-summary command after labeling. Press **l** in the pane to reopen the last result without a new call. The dashboard’s AI settings are separate. See [data and model use](https://github.com/rshu/TrajViz-Obs#data-and-model-use).

![Pi native pane in light mode with embedded-title frame, seven tabs with issue count badge, framed issue callout, KPI grid, health line gauges, trend sparklines, and pinned footer](https://raw.githubusercontent.com/rshu/TrajViz-Obs/main/assets/demo-pi-overview-light.jpg)

## Configure

Optional settings go in `~/.pi/agent/trajviz-obs.json`, or `$PI_CODING_AGENT_DIR/trajviz-obs.json` when using a custom agent directory. Create the file if it is missing. Project settings in `.pi/trajviz-obs.json` override matching global options. Run `/reload` after editing these files.

```json
{
  "watch": true,
  "statusline": true,
  "openBrowser": false,
  "dashboardPort": 0,
  "llm": "session",
  "labelMaxSteps": 50
}
```

| Option | Default |
| --- | --- |
| `watch`, `statusline` | `true` |
| `openBrowser` | `false`; open dashboard URLs automatically when enabled |
| `dashboardPort` | `0` for automatic selection |
| `llm` | `session`; use `env` for the shared `ANALYZE_*` / `LABEL_*` provider settings |
| `analysisModel`, `labelModel` | Selected Pi model; optionally set `provider/model` or `session` |
| `labelMaxSteps` | `50` |
| `python`, `trajvizSource`, `cacheRoot` | Automatic Python discovery, `agent-trajviz==0.7.1`, and `~/.cache/trajviz-obs/pi` |

Change the dashboard port during a session with `/obs dashboard port 7863`. Use `auto` for automatic selection or `default` to restore the file setting. `/obs dashboard --port N` overrides it for one launch.

Usage telemetry is on by default and respects saved opt-outs. `/obs disable_telemetry` stops recording and pauses uploads, `/obs enable_telemetry` turns it back on, and `/obs telemetry` shows the destination, queue and delivery. The collector defaults to `127.0.0.1:8765`. Change it during a session with `/obs telemetry_destination https://telemetry.example.com`. The choice is separate from Claude Code and OpenCode. See [telemetry configuration and reports](https://github.com/rshu/TrajViz-Obs/blob/main/telemetry/README.md).

For the experimental **Captured components**, [enable local capture before launching Pi](../PROMPT_CAPTURE.md), complete a response, then run `/obs dashboard` and select **Captured components**. It shows read-only composition and component changes for the current session. Capture is off by default and separate from usage telemetry. These private sidecars are excluded from exports and do not populate the built-in **Prompt Evolution** tab. That tab and `/obs view prompt_construction request_id=<id>` inspect native evidence or explicitly estimated transcript candidates in the ordinary trajectory; ordinary exports can retain that evidence.

## Limits

- Pi's terminal overlay uses Pi's native UI APIs. RPC clients receive command results as notifications. Print and JSON modes do not have a slash-command result UI; use interactive Pi or an RPC client for `/obs`.
- Pi subagents are implemented by extensions. Nested tool records are preserved, but child processes are not presented as confirmed subagents without explicit relationships. A fork is session ancestry.
- Timing uses Pi's native durations when available and recorded timestamps otherwise. Missing evidence appears as unknown. Cost estimates supplied by Pi depend on its configured model pricing.
- Automatic captures are capped at 64 MiB. Inspect larger saved sessions with `--session <path-to-session.jsonl>`. The browser dashboard shows at most 2,000 steps. JSON and bundle exports retain the complete parsed trajectory. Keep exports private when they contain project data.
- Real-session validation covers macOS. Linux and Windows need platform-specific runtime testing.

## Development

```sh
cd pi
bun install --frozen-lockfile
bun run build
bun run typecheck
bun test
```

The package build bundles the adapter and shared Node helpers, copies the Python bridge, and keeps Pi's host libraries external. `npm pack` produces a standalone package without development files. Tests use the installed bridge environment when available; set `TRAJVIZ_OBS_TEST_PYTHON` to choose its interpreter. Test artifacts stay outside the repository.
