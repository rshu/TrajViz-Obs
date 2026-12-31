# TrajViz Obs for OpenCode 1 and 2

Inspect session health, tools, subagents, context use, and step labels. Use `/obs` for a summary and `/obs dashboard` for the browser dashboard.

Use `/obs language zh-CN` for Simplified Chinese or `/obs language en` for English. OpenCode 2 Desktop also has a **中文 / EN** button. The choice lasts for the current client, or for the current chat on Desktop 1.x. The browser dashboard has its own language switch.

## Install

Check `opencode --version` for the terminal or **About OpenCode** for Desktop. They can have different versions. Both versions require Git, [Bun](https://bun.sh) **1.3.0+**, and either [uv](https://docs.astral.sh/uv/) or **Python 3.11+ with `venv` and `pip`**.

| Host | Tested on macOS | Configuration | Entry |
| --- | --- | --- | --- |
| [1.x terminal](#opencode-1-terminal) | 1.15.13, 1.16.2, 1.17.0, 1.18.35, 1.19.4, 1.19.6 | `tui.json` → `plugin` | `dist/tui-v1.js` file |
| [1.x Desktop](#opencode-1-desktop) | 1.19.6 | `opencode.json` → `plugin` | `dist/desktop-v1.js` file |
| [2.x terminal](#opencode-2-terminal-and-desktop) | 2.2.5 | `opencode.json` → `plugins` | `opencode` directory |
| [2.x Desktop (Rune)](#opencode-2-terminal-and-desktop) | 2.6.5 | `opencode.json` → `plugins` | `opencode` directory |
| [2.x Desktop (Electron)](#opencode-2-terminal-and-desktop) | 2.3.2, Desktop server 2.5.1 | `opencode.json` → `plugins` | Both `opencode` and `opencode/dist` directories |

### Build the adapter

```sh
git clone https://github.com/rshu/TrajViz-Obs.git
cd TrajViz-Obs/opencode
bun install --frozen-lockfile
bun run build
pwd
```

If you already have a checkout, update it with `git pull --ff-only`, then run the install/build commands in its `opencode` directory. Copy the absolute directory printed by `pwd`, pointing to this checkout's `opencode` subdirectory. Keep the checkout in place so OpenCode can load it.

### Running both versions

You can share a build. Keep the configuration files separate. Older 1.x releases reject the 2.x `plugins` key, and 2.x can mistake the 1.x Desktop file for a plugin directory.

On macOS or Linux, keep the default configuration for 2.x. Put the 1.x files below in `~/.config/opencode-v1/opencode/` and launch your 1.x executable with its own configuration directory.

```sh
XDG_CONFIG_HOME="$HOME/.config/opencode-v1" /absolute/path/to/opencode-1
```

For 1.x Desktop, launch its executable from the same shell with the same environment variable. Project-level `opencode.json` and `opencode.jsonc` still apply. Keep version-specific plugin entries in the separate global files.

### OpenCode 1 terminal

Create or edit `~/.config/opencode/tui.json` on macOS/Linux. If you set `XDG_CONFIG_HOME`, use `$XDG_CONFIG_HOME/opencode/tui.json`. Append the file to the existing `plugin` array or start with this file.

```json
{
  "plugin": ["/absolute/path/TrajViz-Obs/opencode/dist/tui-v1.js"]
}
```

Restart the [OpenCode 1 terminal](https://opencode.ai/v1/docs/tui/) and check the slash picker for **TrajViz Obs** before submitting a command. If it is missing, check your build and path. An unrecognized command can reach the model as a prompt.

1. Complete an assistant turn and enter `/obs`. Use **1–7** to switch tabs, **↑↓** to scroll and **Esc** to return to the prompt. Press **c** to cancel a refresh or dashboard launch in the dialog.
2. Run `/obs pane` to pin live metrics or `/obs pane --session <id>` to follow another session. Widen the terminal if the sidebar is hidden. In the command palette, choose **Open pinned Obs tabs** or **Close Obs sidebar**.
3. Run `/obs dashboard` and press **o** to open the URL. Run `/obs dashboard stop` when finished.

The 1.x terminal accepts `/obs` and `/OBS`. Use **↑/↓** at an empty prompt to recall recent commands. Obs keeps up to 12 short, recognized commands in memory. OpenCode handles longer entries.

The 1.x terminal runs diagnostics locally. For AI analysis, fixes and labeling, see [Options](#options). Both 1.x interfaces support transcript-based Prompt Evolution. The private Captured components tab and agent-facing tool require 2.x.

### OpenCode 1 Desktop

In `~/.config/opencode/opencode.json` or your existing `opencode.jsonc`, add this file to the singular `plugin` array. Keep your other plugins. You can also use the terminal entry in `tui.json`.

```json
{
  "plugin": ["/absolute/path/TrajViz-Obs/opencode/dist/desktop-v1.js"]
}
```

1. Fully quit and reopen Desktop. Use its built-in local server. Check the slash picker for **TrajViz Obs**. If another command already owns `/obs`, the adapter leaves it alone.
2. Complete a task. Type `/obs` or `/obs overview` for metrics up to the start of this command. If Enter selects the command in the picker, press Enter again to send it.
3. Run `/obs dashboard` and open the localhost link for charts, step details, and Prompt Evolution. Run `/obs dashboard stop` to close the server for that session.

**Desktop 1.x uses chat.** Each command adds a turn and may incur model charges. Obs computes results locally and sends a short response through your selected model. Later snapshots count the model reply but exclude the inspection command from repeated-prompt checks.

- `/obs` shows health metrics, peak context, compactions, tool failures and up to three issue categories with affected steps.
- `/obs language zh-CN` switches this chat to Simplified Chinese. Use `/obs language en` to switch back.
- `/obs patterns` shows the finding count and the first finding’s step numbers. Open the local dashboard for the evidence.
- `/obs issue_export` lists issue numbers, categories and steps in chat. It saves the detailed `issues.json` locally and shows its location under `~/.cache` or `$XDG_CACHE_HOME`.
- `/obs telemetry` shows the current setting, queued events and delivery status. Use `/obs disable_telemetry` or `/obs enable_telemetry` to change the setting.

Unsupported commands show the available actions in the same reply. Use `/obs help dashboard` for dashboard details. Setup progress uses OpenCode’s notification API. Some 1.x Desktop builds display only the final chat response. Use the terminal for model-free diagnostics, custom export paths, the live sidebar and updates. The first diagnostic prepares the private runtime and requires network access.

### OpenCode 2 terminal and Desktop

OpenCode Desktop's built-in local server and the terminal use the same global configuration. For **every project** on macOS/Linux, use `~/.config/opencode/opencode.json`. If `opencode.jsonc` already exists in that directory, edit it instead. If neither file exists, create the directory and `opencode.json`:

```sh
mkdir -p ~/.config/opencode
nano ~/.config/opencode/opencode.json
```

If OpenCode is launched with `XDG_CONFIG_HOME`, use `$XDG_CONFIG_HOME/opencode` in place of `~/.config/opencode`.

For the **2.x terminal or Desktop 2.6.5**, use the directory printed by `pwd`. This single entry loads the server, terminal and native Rune panel.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/TrajViz-Obs/opencode"]
}
```

Use **`plugins` (plural)**. Preserve other settings and append the path to the existing array. If upgrading to Desktop 2.6.5, rebuild the adapter and remove any separate `opencode/dist` entry. In nano, save with **Ctrl+O**, **Enter**, then exit with **Ctrl+X**.

**Desktop 2.3.2 (Electron)** needs a second entry for its older GUI. The same build produces both directories. Use the same absolute base path in each entry.

```json
{
  "plugins": [
    "/absolute/path/TrajViz-Obs/opencode",
    "/absolute/path/TrajViz-Obs/opencode/dist"
  ]
}
```

Alternatively, enable it for **one project only** by putting the entry in `opencode.json` or `opencode.jsonc` in that project's root directory. See OpenCode's [configuration](https://opencode.ai/docs/config) and [plugin](https://opencode.ai/docs/plugins) guides.

### Restart and verify OpenCode 2

#### OpenCode Desktop

1. Finish active tasks and quit Desktop (**Cmd+Q** on macOS). Restart its managed server with the matching Desktop CLI, then reopen Desktop. For the standard macOS installation:

   ```sh
   "/Applications/OpenCode.app/Contents/Resources/opencode-cli" service restart
   ```

   Use the server's original launch environment if you customized its configuration or data directories. Quitting Desktop alone can leave its server running; a different terminal OpenCode version can replace that service with its own version.
2. Select the built-in local server and open **Settings → Extensions → Plugins**. Enable **TrajViz Obs**. If prompted, review and approve `server-write`. Desktop 2.6.5 uses this permission to call the Obs server and create a session fork after you confirm a fix.
3. Open a project, complete an assistant response and enter `/obs` in the composer. The seven-tab panel opens beside the conversation.
4. Run `/obs dashboard` or choose **Dashboard** in the panel, then **Open dashboard** in the result. Run `/obs dashboard stop` when done.

On **Desktop 2.6.5**, click a tab or type its name in the panel’s command field. Try `doctor` or `step 3` there. **Expand** widens the panel. **Refresh** updates it once and **Watch** controls automatic refreshes. Use **Last result** to reopen a result without rerunning the command.

If `/obs` is missing, check the [adapter paths](#opencode-2-terminal-and-desktop) for your Desktop version. Rebuild and restart if necessary. After a GUI change, use **Reload** under **Plugins** and approve the new build if prompted.

#### OpenCode terminal

Close the TUI. From the project you want to observe, restart OpenCode's background server and reopen OpenCode:

```sh
opencode service restart
opencode
```

For standalone sessions, close and rerun `opencode --standalone`. With `--server`, restart the connected server and reconnect the TUI instead. Complete an assistant response, then run `/obs` and `/obs dashboard`.

In either OpenCode 2 interface or the OpenCode 1 terminal, `/obs help` shows the basics. `/obs doctor` checks the core runtime and lists optional features without installing packages. The first session analysis prepares a private TrajViz runtime. `/obs dashboard` adds its dashboard dependencies automatically. First-time setup requires network access.

### Update or remove

**OpenCode 1** uses the terminal for `/obs update --check` and `/obs update`. Finish tasks using the checkout, then confirm the revision. If you request cancellation after the checkout starts changing, wait for the final build result. Restart the terminal and Desktop to load the new build. For a Desktop-only setup, run `git pull --ff-only`, `bun install --frozen-lockfile`, and `bun run build` in the checkout’s `opencode` directory, then quit and reopen Desktop. To disable version notices, set `TRAJVIZ_OBS_UPDATE_NOTICES=0` before starting the terminal. To uninstall, remove the respective entry from `tui.json` or `opencode.json` and restart.

**OpenCode 2** supports packages and local checkouts. When you use `/obs`, the terminal and Desktop can show a notice for a newer Obs release. Local checkouts share a daily check on the connected server. If the same update is still available a week later, Obs can remind you. OpenCode handles packages configured to update automatically. Set `TRAJVIZ_OBS_UPDATE_NOTICES=0` in the server’s launch environment to turn off Obs notices.

Run `/obs update --check` in the terminal or Desktop to inspect the connected server's Obs installation. Run `/obs update` to review an available update. For local checkouts in Desktop, choose **Update** or **Cancel**. For package installs on Desktop 2.6.5, use **Settings → Extensions → Plugins** or run the update commands in the terminal. In the terminal, press **Enter** or **y** to approve, **Esc** or **n** to cancel. Package updates preserve your settings, preferences and exact pins. On shared servers, the update affects all clients.

For the local-checkout installation above, `/obs update --check` shows the installed and available versions and Git revisions. `/obs update` reviews the exact revision, asks for confirmation, fast-forwards the checkout, installs locked dependencies, and builds both interfaces automatically. Finish all tasks on that server first. Automatic local updates require a clean official checkout on `main` tracking `origin/main`; local changes, custom branches, linked worktrees, or incomplete builds require manual attention. Git transport rewrites are shown in the confirmation.

After reconnecting, run `/obs update --check` to verify the server installation. Desktop 2.6.5 may ask you to approve changed GUI files again. If the earlier build is still loaded, [restart the server and interface](#restart-and-verify-opencode-2). Other projects sharing the checkout also receive its file changes.

A reconnect closes any unconfirmed update prompt. Cancelling before dispatch leaves the package unchanged. After dispatch, cancellation stops waiting, but the server may still finish. If the plugin reloads or disconnects, wait for OpenCode to reconnect and run `/obs update --check` before trying another update. The read-only `obs` agent tool cannot update installations.

If an older plugin does not recognize the update command or its server API, run `git pull --ff-only` in the checkout, then run `bun install --frozen-lockfile` and `bun run build` inside its `opencode` directory. Restart the server and interface afterward.

To disable the adapter, remove its entries from `plugins` (including the separate `opencode/dist` entry on Electron) and repeat the restart step.

## Use

For 1.x Desktop, see [Desktop commands](#opencode-1-desktop). The following commands apply to the 1.x terminal and both 2.x interfaces.

After an assistant response, run `/obs` to open the seven tabs. Use `/obs overview` for a summary, `/obs last` to reopen the previous result or `/obs dashboard` for the browser dashboard. Press **o** in the 1.x terminal. In 2.x, use **Open dashboard** in Desktop. In the terminal, press **o** to open the URL or **c** to copy it. Over SSH, forward the displayed port. Copying requires a terminal that allows OSC 52 clipboard requests.

The [browser dashboard guide](https://github.com/rshu/TrajViz-Obs#browser-dashboard) covers per-step charts, Workflow, the execution timeline, and Deep Dive. For a saved session, use the stop command shown in the launch result. It includes the session selector and any capture session ID.

Use `/obs issue_export [-o review.json]` to list issue numbers and save bilingual suggestions. In **OpenCode 2** terminal and Desktop, `/obs auto_fix` lists choices when several findings qualify. To preview issue 3 directly, use `/obs auto_fix #3` or `/obs auto_fix --issue 3`. Only findings marked `[auto-fix]` qualify. You can preview with uncommitted changes. [Apply fix](../README.md#review-and-fix-issues) requires a clean checkout and creates an isolated fork on the connected server. OpenCode 1.19.6 keeps forks in the original directory, so automatic edits are unavailable there.

After reviewing the preview in the terminal, press **Enter** or **y** to approve, **Esc** or **n** to cancel. In Desktop, choose **Apply fix**, then **Copy launch command**. Run the full command on the server’s machine. In the fork, use `/obs auto_fix --retry` to review and repeat the original prompt and `/obs auto_fix --finish` to compare the results. After closing the fork, review removal with `/obs auto_fix cleanup` in the original session.

`/obs analyze` shows the current turn. Use `--new` or `--reset` to start a new thread, or `--once` for a single question outside the thread. In either terminal, press **c** on an analysis or fixes result to copy the answer. Press **l** in the pane to reopen the last result without a new call. Desktop 2.6.5 offers **Copy result** and **Last result**. After `/obs label`, use the displayed `/obs labels` command for a phase summary.

On **3 · Issues**, use **j/k** in the terminal to select a finding. Press **i** for a one-off AI question or **a** to preview an eligible fix in 2.x or review manual guidance in 1.x. On Desktop 2.6.5, click a step number, **Ask AI** or **Preview fix** on the finding.

**4 · Patterns** and `/obs patterns` explain repeated behavior and resource spikes. In Issues and Patterns, use **[** / **]** or **←/→** to select a cited step, **e** to inspect it and **b** to return. On Desktop, click the step.

**7 · Timeline** shows the latest steps first. In the terminal, press **e** to filter errors or **t** for the full timeline. Desktop offers both controls. Use `/obs step N` for any step.

Use `/obs dashboard --html session.html` to save an offline copy. Add `--dark` for dark charts, or `--inline-plotly` to a live dashboard command to make its browser HTML exports work offline.

In either terminal, press **?** to see shortcuts for the current tab. Press **?** or **Esc** to return. On Overview, press **t** for the slowest measured step or **u** for the step with the most tokens. You can also click an activity chart to inspect its peak. Press **f** to expand the metrics and trends, then **f** again to restore the summary.

Use **1–7** or **Tab / Shift+Tab** to switch tabs. Press **v** in Tools or Agents for the full view. Press **r** to refresh, **w** to toggle watch, **d** for the dashboard, **0** to return to live and **x** to close. In the focused Desktop panel, **?** opens shortcut help and **/** focuses the command field. Shortcuts pause while you type.

In either terminal, use **b/n** to page through results and **c** to copy the result or dashboard URL. During a command, **c** cancels when the progress indicator offers **Cancel**. Desktop 2.6.5 offers **Previous**, **Next**, **Copy result** and **Copy URL** when available. You can also run `/obs cancel` to stop a command.

- **1.x terminal** uses a separate sidebar. Choose **Open tabs** first. **Esc** dismisses the dialog. Run `/obs pane close` to unpin the sidebar.
- **2.x terminal** supports **s** to expand a shortened session title. **Esc** returns to the prompt and closes the pane if there’s no room to dock it. Run `/obs pane` to refocus.
- **2.x** [charts](https://github.com/rshu/TrajViz-Obs#demo) show token use, context occupancy and step time excluding recorded subagent waits. Terminal token traces share a scale. In **Tools**, **×** marks failures even with `NO_COLOR=1`. **Agents** shows activity by step.

Use `/obs help` for a quick start, `/obs help <command>` for a topic or `/obs help all` for the full list. `/obs sessions` lists project sessions with local timestamps and available token and file counts. Add `--session <id|prefix|path>` to inspect a different run for one command. See the [shared usage guide](../README.md#use) for more examples.

To follow a saved run, use `/obs pane --session <id>`. Desktop’s panel commands follow that selection and automatic refresh pauses. Choose **Back to live** on Desktop 2.6.5 or run `/obs` in the 2.x composer to return. In the 1.x terminal, run `/obs pane`.

`/obs compare <other>` and `/obs scorecard <other>` use the first named run as the baseline. Add `--reverse` to use the current run as the baseline, or compare saved runs with `/obs scorecard <first> <second> --no-self`.

For a saved OTLP capture, use `/obs sessions --session /path/to/capture`, then `/obs overview --session /path/to/capture --session-id <id>`. Each selected session has separate artifacts and model history. Refresh imported sessions manually after their inputs change. The default TrajViz **0.7.1** runtime provides **37 single-run views**, including `/obs view data_quality` and `/obs view prompt_construction request_id=<id>`. Its built-in **Prompt Evolution** tab shows native evidence or explicitly estimated transcript candidates from the loaded trajectory.

## Options

**OpenCode 1 terminal** accepts a path and options pair in `tui.json`. For example, to opt into model commands, set the [environment provider settings](https://github.com/rshu/TrajViz-Obs#configure) and use this entry.

```json
{
  "plugin": [["/absolute/path/TrajViz-Obs/opencode/dist/tui-v1.js", { "llm": "env" }]]
}
```

The 1.x terminal also accepts `watch`, `statusline`, `dashboardPort`, `openBrowser`, `python`, `trajvizSource`, `cacheRoot`, and `labelMaxSteps`. It stores its runtime under `trajviz-obs/opencode1` in the cache directory. Telemetry preferences and saved dashboard port settings are shared with 2.x when both use the same local state directory.

**OpenCode 2** accepts an object in `opencode.json`. This example covers the terminal and Desktop 2.6.5.

```json
{
  "plugins": [{
    "package": "/absolute/path/TrajViz-Obs/opencode",
    "options": { "watch": true, "openBrowser": false, "dashboardPort": 0 }
  }]
}
```

On **Desktop 2.3.2 (Electron)**, keep both entries. To customize the GUI, set `watch`, `statusline` and `openBrowser` in `options` on the second entry (`opencode/dist`). Keep server options such as `dashboardPort` on the first (`opencode`).

In 2.x, `llm` defaults to `session`, using OpenCode's selected model. `analysisModel` and `labelModel` accept `session` or `provider/model`. Model commands show the model, call count and estimated input. They ask before more than four calls. Labeling defaults to 50 steps (`labelMaxSteps`). Results show measured tokens when the provider reports them. Some OpenCode versions return only the answer. Per-request `--max-tokens` and `--temperature` require `llm: "env"` and the [environment provider settings](https://github.com/rshu/TrajViz-Obs#configure).

By default the first snapshot enables a live summary of context, cost and errors. OpenCode 2 Desktop and the terminal remember watch and statusline toggles independently. Desktop 2.6.5 shares these preferences across its windows. Saved preferences override the configuration defaults.

`python` overrides interpreter discovery; `trajvizSource` overrides the TrajViz requirement. `cacheRoot` moves the private runtime and session artifacts. Dashboards bind to localhost and stop with `/obs dashboard stop`, `/obs converge stop`, or plugin unload.

Use `/obs dashboard port` to see the effective default or `/obs dashboard port 7863` to change it on the 1.x terminal machine or connected 2.x server during a session. It applies to the next dashboard launch. `auto` selects a port automatically and `default` restores `dashboardPort` from the plugin options. `dashboardPort: 0` means automatic selection. `/obs dashboard --port N` overrides the default for one launch.

OpenCode 2 Desktop and the TUI read full history from their connected server. Headless tool calls discover OpenCode's local service; custom servers can set `serverUrl` to a loopback URL on that server's host and `serverPasswordEnv` (default `OPENCODE_PASSWORD`). Set the named password variable in that server's launch environment. History before compaction is retained. Forks remain separate runs; confirmed subagent sessions appear in the parent trajectory.

Live captures are limited to 32 MiB and 64 sessions in one family. OpenCode 2 supports up to 32 levels of nested agents. For larger inputs, export the session and use `--session /path/to/export.json`.

Usage telemetry is on by default and respects saved opt-outs. Run `/obs disable_telemetry` to stop recording and pause uploads, or `/obs enable_telemetry` to turn it back on, in Desktop or the terminal. The preference persists in the 1.x host’s state directory or the connected 2.x server. The collector defaults to `127.0.0.1:8765`. After enabling, reopen any existing dashboards to include browser interactions.

Use `/obs telemetry` to check the destination, queue and delivery. On 1.x Desktop, configure the collector in the app’s launch environment. In the terminal or 2.x Desktop, `/obs telemetry_destination` shows the full URL. `/obs telemetry_destination https://telemetry.example.com` changes it immediately on the 1.x terminal machine or 2.x server and adds `/v1/events` automatically. `default` restores the launch setting or the loopback collector. For authenticated delivery, set `TRAJVIZ_OBS_TELEMETRY_TOKEN` and the full `/v1/events` URL in `TRAJVIZ_OBS_TELEMETRY_URL` in that host’s launch environment. Obs uses that token only for this exact endpoint, including when a client specifies `--use-launch-token`. [Telemetry setup](https://github.com/rshu/TrajViz-Obs/blob/main/telemetry/README.md#plugin-configuration)

OpenCode 1 reports the terminal or Desktop server version when available. OpenCode 2 clients on a shared server use its installation ID and version. The first upload can omit the version while the collector confirms support.

On OpenCode 2, for the experimental **Captured components**, [enable local capture on the server before launch](../PROMPT_CAPTURE.md), complete a response, then run `/obs dashboard` and select **Captured components**. TUI and Desktop use the same read-only, current-session view. Capture is off by default and separate from usage telemetry. These private sidecars are excluded from exports and do not populate the built-in **Prompt Evolution** tab; native prompt evidence already in an ordinary trajectory can be exported.

## Development

From the checkout's `opencode` directory (packaging also requires Node.js/npm):

```sh
bun run typecheck
bun run test
npm pack
```

The package includes terminal and Desktop components plus the shared Python runtime. The 2.x Desktop extension uses OpenCode's experimental GUI API. Keep private session fixtures, logs, and test output outside the repository.
