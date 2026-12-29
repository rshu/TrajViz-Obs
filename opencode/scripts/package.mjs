import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('../..', import.meta.url))
const output = path.join(root, 'opencode/runtime/bridge')
await rm(path.dirname(output), { recursive: true, force: true })
await mkdir(output, { recursive: true })
const python = input => { const p = input.split(path.sep).join('/'); return !/(?:^|\/)(?:\.venv|tests|__pycache__|\.pytest_cache|\.ruff_cache)(?:\/|$)/.test(p) && (p.endsWith('.py') || !path.extname(p)) }
await cp(path.join(root, 'bridge/trajviz_obs'), path.join(output, 'trajviz_obs'), { recursive: true, filter: python })
for (const name of ['bootstrap.py', 'trajviz_obs_cli.py', 'telemetry_client.py', 'telemetry_protocol.py', 'prompt_capture.py']) {
  await cp(path.join(root, 'bridge', name), path.join(output, name))
}
await cp(path.join(root, 'LICENSE'), path.join(root, 'opencode/LICENSE'))
const types = await readFile(path.join(root, 'types/index.d.ts'), 'utf8')
await writeFile(path.join(root, 'opencode/src/types.ts'), '// Shared bridge snapshot contract. Generated from types/index.d.ts by the package build.\n' + types.slice(types.indexOf('export type TranscriptInfo'), types.indexOf("export type SessionState")))

// This ignored directory ships in the npm package. Drop stale copies when a
// shared module is renamed, just as we do for the generated bridge above.
const shared = path.join(root, 'opencode/src/shared')
await rm(shared, { recursive: true, force: true })
await mkdir(shared, { recursive: true })
for (const name of ['args.ts', 'display.ts', 'delivery-status.ts', 'telemetry-version.ts', 'identity.ts']) {
  await cp(path.join(root, 'hooks/lib', name), path.join(shared, name))
}

// Keep the published adapter self-contained, including the shared pane formatters.
for (const name of [
  'auto-fix.ts', 'command-args.ts', 'comparison-summary.ts', 'diagnostics.ts', 'doctor.ts', 'help.ts', 'result-page.ts', 'local-update.ts', 'patterns.ts',
  'prompt-capture.ts', 'quality.ts', 'session-list.ts', 'statusline.ts', 'terminal-tables.ts', 'timeline.ts', 'tool-page.ts', 'tui-widgets.ts', 'update-notice.ts', 'update-notice-store.ts',
]) {
  const source = await readFile(path.join(root, 'shared', name), 'utf8')
  await writeFile(path.join(shared, name), source
    .replace(/'\.\.\/hooks\/lib\/(args|display)(?:\.js)?'/g, "'./$1.js'")
    .replace("'./statusline'", "'./statusline.js'")
    .replace("'./terminal-tables.js'", "'./terminal-tables.js'")
    .replace(/'\.\.\/types(?:\/index\.js)?'/g, "'../types.js'"))
}
