# TrajViz Obs for OpenCode 2

Inspect session health, tools, subagents, context use, and step labels with `/obs` in OpenCode's terminal or Desktop app. The browser dashboard and Python analysis engine are shared with the Claude Code plugin.

## Install

Requires [OpenCode 2](https://opencode.ai/docs/), Git, [Bun](https://bun.sh) **1.3.0+**, and either [uv](https://docs.astral.sh/uv/) or **Python 3.11+ with `venv` and `pip`**. Tested on terminal **2.2.5** and Desktop **2.3.2** on macOS, with Bun **1.3.14**. Check your terminal versions with `opencode --version` and `bun --version`.

### 1. Build the adapter and find its path

```sh
git clone https://github.com/rshu/TrajViz-Obs.git
cd TrajViz-Obs/opencode
bun install --frozen-lockfile
bun run build
pwd
```

If you already have a checkout, update it with `git pull --ff-only`, then run the install/build commands in its `opencode` directory. Copy the absolute directory printed by `pwd`, pointing to this checkout's `opencode` subdirectory. Keep the checkout in place; OpenCode loads the adapter from this path.

### 2. Configure Desktop or the terminal

OpenCode Desktop's built-in local server and the terminal use the same global configuration. For **every project** on macOS/Linux, use `~/.config/opencode/opencode.json`. If `opencode.jsonc` already exists in that directory, edit it instead. If neither file exists, create the directory and `opencode.json`:

```sh
mkdir -p ~/.config/opencode
nano ~/.config/opencode/opencode.json
```

If OpenCode is launched with `XDG_CONFIG_HOME`, use `$XDG_CONFIG_HOME/opencode` in place of `~/.config/opencode`.

For a new file, paste the following and replace the example path with your `pwd` output:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/TrajViz-Obs/opencode"]
}
```

Use **`plugins` (plural)** for OpenCode 2. In an existing file, preserve other settings and add this top-level field, or append the adapter path to its existing array. If TrajViz Obs is already listed, update that entry in place. Save in nano with **Ctrl+O**, **Enter**, then exit with **Ctrl+X**.

Alternatively, enable it for **one project only** by putting the entry in `opencode.json` or `opencode.jsonc` in that project's root directory. See OpenCode's [configuration](https://opencode.ai/docs/config) and [plugin](https://opencode.ai/docs/plugins) guides.

### 3. Restart and verify

#### OpenCode Desktop

1. Finish active tasks and quit Desktop (**Cmd+Q** on macOS). Restart its managed server with the matching Desktop CLI, then reopen Desktop. For the standard macOS installation:

   ```sh
   "/Applications/OpenCode.app/Contents/Resources/opencode-cli" service restart
   ```

   Use the server's original launch environment if you customized its configuration or data directories. Quitting Desktop alone can leave its server running; a different terminal OpenCode version can replace that service with its own version.
2. With Desktop's built-in local server selected, open **Settings → Extensions → Plugins**. Find **trajviz-obs** and make sure its switch is on; this enables the Desktop commands and pane.
3. Open a project and session, complete an assistant response, then enter these commands one at a time in the chat composer:

```text
/obs
/obs dashboard
```

`/obs` opens the summary. If Enter selects it from the slash-command picker, press Enter again to submit it. `/obs dashboard` starts the browser dashboard. Click **Open dashboard** in its result, and run `/obs dashboard stop` when done.

For an optional live panel beside the conversation, run `/obs pane`; use **Expand** for a larger view.

If the plugin is missing, check the global configuration and the absolute adapter path from step 1, then restart the app. If its Desktop UI fails to load, use **Reload** on the plugin's settings row. See OpenCode's [Desktop plugin guidance](https://opencode.ai/docs/plugins#desktop).

#### OpenCode terminal

Close the TUI. From the project you want to observe, restart OpenCode's background server and reopen OpenCode:

```sh
opencode service restart
opencode
```

For standalone sessions, close and rerun `opencode --standalone`. With `--server`, restart the connected server and reconnect the TUI instead. Complete an assistant response, then run `/obs` and `/obs dashboard`.

In either interface, `/obs help` lists commands and `/obs doctor` checks setup. The first diagnostic command prepares a private TrajViz runtime; `/obs dashboard` adds its dashboard dependencies automatically. First-time setup requires network access.

### Update or remove

When you use `/obs`, the terminal and Desktop can show a notice for a newer Obs release. Local checkouts share a daily check on the connected server and show each new release once. OpenCode handles packages configured to update automatically. Set `TRAJVIZ_OBS_UPDATE_NOTICES=0` in the server’s launch environment to turn off Obs notices.

Run `/obs update --check` in the terminal or Desktop to inspect the connected server's Obs installation. `/obs update` applies an available host-managed package update after confirmation: click **Update** in Desktop, or press **u** in the terminal (**x** or **Esc** cancels). It targets only Obs, keeps configuration and telemetry preferences, and lets OpenCode reload the affected plugin instances. Exact version and commit pins stay pinned. On a shared or remote server, the update affects its installation for all clients; the confirmation names the server and project.

For the local-checkout installation above, `/obs update --check` shows the installed and available versions and Git revisions. `/obs update` reviews the exact revision, asks for confirmation, fast-forwards the checkout, installs locked dependencies, and builds both interfaces automatically. Finish all tasks on that server first. Automatic local updates require a clean official checkout on `main` tracking `origin/main`; local changes, custom branches, linked worktrees, or incomplete builds require manual attention. Git transport rewrites are shown in the confirmation.

OpenCode can reload the local plugin as the built files change. After reconnecting, use `/obs update --check` to see whether both the server and the interface loaded the updated build. If the earlier build is still loaded, restart the server with its matching-version CLI and original launch environment, then reopen the interface. For Desktop's managed server, use the restart step above. Other projects sharing the checkout also receive its file changes.

A reconnect closes any unconfirmed update prompt. Cancelling before dispatch leaves the package unchanged. After dispatch, cancellation stops waiting, but the server may still finish. If the plugin reloads or disconnects, wait for OpenCode to reconnect and run `/obs update --check` before trying another update. The read-only `obs` agent tool cannot update installations.

If an older plugin does not recognize the update command or its server API, run `git pull --ff-only` in the checkout, then run `bun install --frozen-lockfile` and `bun run build` inside its `opencode` directory. Restart the server and interface afterward.

To disable the adapter, remove its entry from the configuration you edited and repeat the restart step.

## Use

After an assistant response, run `/obs` or `/obs overview` for a summary. Open the live panel with `/obs pane`, or start the browser dashboard with `/obs dashboard`. Use **Open dashboard** in Desktop or **Open URL** in the terminal. For a remote server, forward its displayed port.

The [browser dashboard guide](https://github.com/rshu/TrajViz-Obs#browser-dashboard) covers per-step charts, Workflow, the execution timeline, and Deep Dive. For a saved session, use the stop command shown in the launch result. It includes the session selector and any capture session ID.

Use `/obs dashboard --html session.html` to save an offline copy. Add `--dark` for dark charts, or `--inline-plotly` to a live dashboard command to make its browser HTML exports work offline.

The panel has Overview, Tools, Issues, Patterns, Agents, Context, and Timeline tabs. See the [demo screenshots](https://github.com/rshu/TrajViz-Obs#demo). `/obs pane close` closes it. `/obs watch off` disables automatic refresh; `/obs statusline on` adds a compact status summary. `/obs cancel` cancels a running command.

Overview charts show tokens, context, and step time excluding recorded subagent waits. Tools ranks calls and outcomes; Agents shows activity by work step. Charts follow OpenCode's theme and distinguish missing measurements from zero. Set `NO_COLOR=1` for monochrome terminal charts.

Focus the panel to switch tabs with **1–7**. In Desktop, use **Expand** for a larger view; the panel's command field runs additional `/obs` commands. In the terminal, scroll with **↑↓**, **PgUp/PgDn**, or **Home/End**, and toggle fullscreen with **f**.

Use `/obs help` for all commands. Diagnostics, exports, comparisons, analysis, fixes, step labeling, and attribution follow the [shared usage guide](https://github.com/rshu/TrajViz-Obs#use). `/obs sessions` lists this project's saved sessions; session commands accept `--session <id|prefix|path>`.

For a saved OTLP capture, use `/obs sessions --session /path/to/capture`, then `/obs overview --session /path/to/capture --session-id <id>`. Each selected session has separate artifacts and model history. Refresh imported sessions manually after their inputs change. The default TrajViz **0.7.1** runtime provides **37 single-run views**, including `/obs view data_quality` and `/obs view prompt_construction request_id=<id>`. Its built-in **Prompt Evolution** tab shows native evidence or explicitly estimated transcript candidates from the loaded trajectory.

## Options

To set options, replace the adapter's existing string entry with an object:

```json
{
  "plugins": [{
    "package": "/absolute/path/TrajViz-Obs/opencode",
    "options": { "watch": true, "statusline": false, "openBrowser": false, "dashboardPort": 0 }
  }]
}
```

`llm` defaults to `session`, using OpenCode's selected model. `analysisModel` and `labelModel` accept `session` or `provider/model`. Model commands show their call plan and ask before more than four calls; labeling defaults to 50 steps (`labelMaxSteps`). Native generation uses OpenCode's configured output settings and does not return per-call usage. Per-request `--max-tokens` and `--temperature` require `llm: "env"` and the [environment provider settings](https://github.com/rshu/TrajViz-Obs#configure).

Desktop and the terminal remember watch and statusline toggles independently. Saved preferences override these configuration defaults.

`python` overrides interpreter discovery; `trajvizSource` overrides the TrajViz requirement. `cacheRoot` moves the private runtime and session artifacts. Dashboards bind to localhost and stop with `/obs dashboard stop`, `/obs converge stop`, or plugin unload.

Use `/obs dashboard port` to see the effective default or `/obs dashboard port 7863` to change it on the connected server during a session. It applies to the next dashboard launch. `auto` selects a port automatically and `default` restores `dashboardPort` from the plugin options. `dashboardPort: 0` means automatic selection. `/obs dashboard --port N` overrides the default for one launch.

Desktop and the TUI read full history from their connected server. Headless tool calls discover OpenCode's local service; custom servers can set `serverUrl` to a loopback URL on that server's host and `serverPasswordEnv` (default `OPENCODE_PASSWORD`). Set the named password variable in that server's launch environment. History before compaction is retained. Forks remain separate runs; confirmed subagent sessions appear in the parent trajectory.

Live captures are limited to 32 MiB and 64 sessions in one family. For larger inputs, export the session and use `--session /path/to/export.json`.

Usage telemetry is on by default; saved opt-outs are preserved. Run `/obs disable_telemetry` to stop recording and pause uploads, or `/obs enable_telemetry` to turn it back on, in Desktop or the terminal. Both save the preference on the connected OpenCode server, where it takes effect immediately and persists across restarts. The collector defaults to `127.0.0.1:8765`. After enabling, reopen any existing dashboards to include browser interactions.

Run `/obs telemetry` to check delivery or `/obs telemetry_destination` to see the collector. `/obs telemetry_destination https://telemetry.example.com` changes it immediately on the connected server and adds `/v1/events` automatically. `default` restores the server’s launch setting or the loopback collector. For authenticated delivery, set `TRAJVIZ_OBS_TELEMETRY_TOKEN` and the full `/v1/events` URL in `TRAJVIZ_OBS_TELEMETRY_URL` in the server’s launch environment. The server uses that token only for this exact endpoint, including when a client specifies `--use-launch-token`. [Telemetry setup](https://github.com/rshu/TrajViz-Obs/blob/main/telemetry/README.md#plugin-configuration)

Desktop and terminal clients on a shared OpenCode server share its telemetry installation ID. Agent version, when available, is the connected OpenCode server version.

For the experimental **Captured components**, [enable local capture on the server before launch](../PROMPT_CAPTURE.md), complete a response, then run `/obs dashboard` and select **Captured components**. TUI and Desktop use the same read-only, current-session view. Capture is off by default and separate from usage telemetry. These private sidecars are excluded from exports and do not populate the built-in **Prompt Evolution** tab; native prompt evidence already in an ordinary trajectory can be exported.

## Development

From the checkout's `opencode` directory (packaging also requires Node.js/npm):

```sh
bun run typecheck
bun run test
npm pack
```

The package includes terminal and Desktop components plus the shared Python runtime. The Desktop extension uses OpenCode's experimental GUI API. Keep private session fixtures, logs, and test output outside the repository.
