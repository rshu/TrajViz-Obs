import { AsyncLocalStorage } from 'node:async_hooks'
import { setupPhase } from './setup-progress.js'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdir, readFile, writeFile, rename, access, unlink } from 'node:fs/promises'
import { constants, accessSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { DEFAULT_SOURCE, ENV_REVISION, PYTHON_CANDIDATES, runtimeMatches, VERSION_PROBE } from './runtime-version.js'

export type Options = {
  python?: string; trajvizSource?: string; cacheRoot?: string; serverUrl?: string; serverPasswordEnv?: string
  llm?: 'session' | 'env'; analysisModel?: string; labelModel?: string; labelMaxSteps?: number
  openBrowser?: boolean; watch?: boolean; statusline?: boolean; dashboardPort?: number
}
type Environment = { python: string; source: string; trajviz: string; revision: number; extras: string[]; pythonOption?: string; sourceCwd?: string }
/** Desktop launchers can omit user-local Python and uv. Keep the host's PATH first. */
function runtimeEnv(): NodeJS.ProcessEnv {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return process.env
  const dirs = (process.env.PATH || '/usr/bin:/bin').split(path.delimiter)
  const home = homedir()
  if (path.isAbsolute(home) && !home.includes(path.delimiter)) dirs.push(path.join(home, '.local/bin'))
  if (process.platform === 'darwin') dirs.push('/opt/homebrew/bin')
  dirs.push('/usr/local/bin')
  return { ...process.env, PATH: [...new Set(dirs)].join(path.delimiter) }
}

/** Installer progress is captured, so a failed setup must carry its useful cause. */
function setupFailure(message: string, stderr: string): string {
  const clean = stderr
    .replace(/(?:\u001b\]|\u009d)[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)/g, '')
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/gi, '$1[redacted]@')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^?#\s]+)[?#][^\s]*/gi, '$1?[redacted]')
  const lines = clean.split('\n').map(line => line.trim()).filter(line => line && !setupPhase(line))
  const relevant = lines.filter(line => /\b(error|failed|failure|could not|cannot|no matching|not found|timed out|refused|denied|ssl|certificate)\b/i.test(line))
  const tail = (relevant.length ? relevant : lines).slice(-6).join('\n').slice(-1600)
  return tail ? `${message.replace(/; see the setup progress above\.?/i, '.')}\nSetup output:\n${tail}` : message
}
export const exists = async (p: string) => access(p, constants.F_OK).then(() => true, () => false)
export async function atomicJSON(file: string, value: unknown): Promise<void> {
  return atomicFile(file, JSON.stringify(value))
}
export async function atomicFile(file: string, data: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, data, { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
  } finally { await unlink(temp).catch(() => {}) }
}

export function stopChild(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.stdin.end()
  if (process.platform === 'win32') {
    if (child.pid) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).unref()
  } else if (child.pid) {
    try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
    const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) { try { process.kill(-child.pid!, 'SIGKILL') } catch { child.kill('SIGKILL') } } }, 2000)
    timer.unref()
    child.once('close', () => clearTimeout(timer))
  }
}

type Progress = (message: string) => void
// A setup with an alternate source uses a separate Runtime within the same command.
const progressScope = new AsyncLocalStorage<Progress>()

export class RuntimeUnavailable extends Error {}

export class Runtime {
  readonly cache: string
  readonly children = new Set<ChildProcessWithoutNullStreams>()
  private environment?: Environment
  private preparing?: Promise<Environment>
  private readonly observers = new Set<Progress>()
  private phase?: string
  private closed = false
  readonly bridge: string
  private readonly protectedInputs?: () => readonly string[]
  constructor(readonly options: Options, readonly cwd: string, host: { cacheNamespace?: string; bridge?: string; protectedInputs?: () => readonly string[] } = {}) {
    this.cache = path.resolve(cwd, options.cacheRoot ?? path.join(process.env.XDG_CACHE_HOME ?? path.join(homedir(), '.cache'), 'trajviz-obs', host.cacheNamespace ?? 'opencode2'))
    this.bridge = host.bridge ?? fileURLToPath(new URL(/* @vite-ignore */ '../runtime/bridge/', import.meta.url))
    this.protectedInputs = host.protectedInputs
  }
  /** Only commands that actually join this install receive its status. */
  async withSetupProgress<T>(listener: Progress, work: () => Promise<T>): Promise<T> {
    let active = true
    const report = (message: string) => {
      if (active && !this.closed) {
        try { listener(message) } catch { /* a dismissed UI must not interrupt installation */ }
      }
    }
    try { return await progressScope.run(report, work) }
    finally { active = false }
  }
  private progress(message: string): void {
    if (this.phase === message) return
    this.phase = message
    for (const report of this.observers) report(message)
  }
  spawn(argv: readonly string[]): ChildProcessWithoutNullStreams {
    if (this.closed) throw new Error('The obs plugin is unloading.')
    if (!argv[0]) throw new Error('Missing executable')
    const child = spawn(argv[0], argv.slice(1), { cwd: this.cwd, env: runtimeEnv(), detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe' })
    this.children.add(child)
    child.once('close', () => this.children.delete(child))
    return child
  }
  bridgeError(argv: readonly string[], error: { code?: string; message?: string }, stderr = ''): Error {
    // Never replay an operation. Recheck this generation on the next request,
    // without evicting a newer interpreter when an older child exits late.
    if (error.code === 'unsupported_trajviz' && this.environment?.python === argv[0]) this.environment = undefined
    const message = error.message ?? 'Bridge operation failed.'
    const setup = error.code === 'setup_failed' && typeof message === 'string'
      && /see the setup progress above|check the package source, network access and cache permissions/i.test(message) && argv.some(value => path.basename(value) === 'bootstrap.py')
    return new Error(setup ? setupFailure(message, stderr) : message)
  }
  async execute<T>(argv: readonly string[], signal?: AbortSignal, timeout = 120_000, maxBytes = 4 * 1024 * 1024, raw = false): Promise<T> {
    signal?.throwIfAborted()
    return new Promise<T>((resolve, reject) => {
      const child = this.spawn(argv)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      let stdout = '', stderr = '', bytes = 0, failure: Error | undefined
      const fail = (error: Error) => { failure ??= error; stopChild(child) }
      const abort = () => fail(new Error('Cancelled.'))
      signal?.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(() => fail(new Error(`Operation exceeded ${Math.round(timeout / 1000)} seconds.`)), timeout)
      child.stdout.on('data', chunk => { bytes += Buffer.byteLength(chunk); if (bytes > maxBytes) fail(new Error('Bridge output exceeded its size limit. Export a smaller view.')); else stdout += chunk })
      const bootstrap = argv.at(-2) === '--request' && path.basename(argv.at(-3) ?? '') === 'bootstrap.py'
      // Setup is shared across sessions. Inference progress belongs only to
      // the invoking command and must never echo provider stderr.
      const operation = path.basename(argv[2] ?? '') === 'trajviz_obs_cli.py'
        ? argv.slice(argv[3] === '--host-parent' ? 5 : 3).find(arg => !arg.startsWith('--host-input=')) : undefined
      const modelProgress = (operation === 'fixes' || operation === 'label') && argv.includes('--plan-hash')
        ? progressScope.getStore() : undefined
      let partial = ''
      child.stderr.on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-65536)
        if ((!bootstrap && !modelProgress) || failure || this.closed) return
        const lines = (partial + chunk).split(/[\r\n]/)
        const tail = lines.pop()!
        partial = tail.length <= 64 ? tail : '…'
        for (const line of lines) {
          if (modelProgress) {
            const step = /^obs-model: (fixes|label) ([1-9]\d{0,5})\/([1-9]\d{0,5})$/.exec(line)
            if (step && step[1] === operation && Number(step[2]) <= Number(step[3])) {
              modelProgress(`${operation === 'label' ? 'Labeling' : 'Reviewing issues'} · Call ${step[2]} of ${step[3]}…`)
            }
          } else {
            const phase = setupPhase(line)
            if (phase) this.progress(phase)
          }
        }
      })
      child.once('error', error => { failure = error })
      child.once('close', code => {
        clearTimeout(timer); signal?.removeEventListener('abort', abort)
        if (failure) { reject(failure); return }
        try {
          if (raw) { if (code !== 0) throw new Error(stderr || 'Command failed'); resolve(stdout as T); return }
          const doc = JSON.parse(stdout)
          // A completed analysis can include a provider error alongside
          // a display reply and usage. Keep that distinct from CLI failures.
          if (doc?.error && !(code === 0 && typeof doc.error === 'string' && typeof doc.reply === 'string')) {
            throw this.bridgeError(argv, doc.error, stderr)
          }
          if (bootstrap && code !== 0) throw new Error(`Obs setup exited with ${code ?? 'a signal'}. Check Python and retry setup.`)
          if (code !== 0) throw new Error(`Bridge exited ${code}: ${stderr.trim().split('\n').slice(-1).join('')}`)
          resolve(doc as T)
        } catch (error) {
          if (!(error instanceof SyntaxError)) { reject(error); return }
          // An interrupted bootstrap can leave private package URLs on stderr.
          reject(new Error(bootstrap ? 'Obs setup returned no valid result. Check Python and retry setup.'
            : `Bridge returned no valid result: ${stderr.trim().split('\n').slice(-1).join('')}`))
        }
      })
    })
  }
  get source(): string { return this.options.trajvizSource?.trim() || DEFAULT_SOURCE }
  /** Explicit setup always checks the interpreter. A one-off alternate source
   * must not replace the running session's configured environment. */
  async setup(extras: string[], source: string | undefined, signal?: AbortSignal): Promise<Environment> {
    signal?.throwIfAborted()
    if (source && source.trim() !== this.source) {
      const alternate = new Runtime({ ...this.options, cacheRoot: this.cache, trajvizSource: source }, this.cwd, { bridge: this.bridge })
      try { return await alternate.ready(extras, signal) } finally { alternate.close() }
    }
    this.environment = undefined
    return this.ready(extras, signal)
  }
  /** Fast, read-only check for whether an optional extra is already present without installing. */
  async hasExtra(extra: string): Promise<boolean> {
    const source = this.source
    const pythonOption = this.options.python ?? ''
    const matches = (env: Environment) => env?.revision === ENV_REVISION && env.source === source
      && runtimeMatches(source, env.trajviz) && (env.pythonOption ?? '') === pythonOption
      && typeof env.python === 'string' && path.isAbsolute(env.python)
      && Array.isArray(env.extras) && env.extras.includes(extra)
    if (this.environment && matches(this.environment)) return true
    try {
      const prior: Environment = JSON.parse(await readFile(path.join(this.cache, 'state.json'), 'utf8'))
      const relativeSource = /^(?:\.\.?[/\\]|~[/\\])/.test(source) && !source.startsWith('~')
      const relative = typeof prior.python === 'string' ? path.relative(this.cache, prior.python).split(path.sep).join('/') : ''
      const managed = /^envs\/[a-f0-9]{24}\/[a-f0-9]{32}\/(?:bin\/python|Scripts\/python\.exe)$/.test(relative)
      return matches(prior) && managed && (!relativeSource || prior.sourceCwd === this.cwd) && await exists(prior.python)
    } catch {
      return false
    }
  }
  async ready(extras: string[] = [], signal?: AbortSignal, install = true): Promise<Environment> {
    signal?.throwIfAborted()
    const source = this.source
    const pythonOption = this.options.python ?? ''
    const matches = (env: Environment) => env?.revision === ENV_REVISION && env.source === source
      && runtimeMatches(source, env.trajviz) && (env.pythonOption ?? '') === pythonOption
      && typeof env.python === 'string' && path.isAbsolute(env.python)
      && Array.isArray(env.extras) && ['llm', 'charts', 'zstd', ...extras].every(e => env.extras.includes(e))
    const verify = async (env: Environment) => {
      try {
        const actual = await this.execute<string>([env.python, '-I', '-c', VERSION_PROBE], signal, 10_000, 4096, true)
        return actual.trim() === env.trajviz
      } catch { signal?.throwIfAborted(); return false }
    }
    const unavailable = () => new RuntimeUnavailable('No compatible Obs runtime found. No packages were installed.')
    const pinned = this.environment
    if (pinned && matches(pinned)) {
      // Normal commands use the pinned runtime. Doctor verifies that it still
      // exists and matches without launching a repair or waiting for setup.
      if (install || await verify(pinned)) return pinned
      if (this.environment === pinned) this.environment = undefined
      throw unavailable()
    }
    const listener = install && progressScope.getStore()
    const observer = listener && ((text: string) => { if (!signal?.aborted) listener(text) })
    if (observer) {
      this.observers.add(observer)
      if (this.phase) observer(this.phase)
    }
    if (install && this.preparing) {
      // Cancelling a waiter must neither block behind nor kill another session's setup.
      const pending = this.preparing
      let cancel: (() => void) | undefined
      try {
        if (!signal) await pending
        else await Promise.race([pending, new Promise<never>((_, reject) => {
          cancel = () => reject(new Error('Cancelled.'))
          if (signal.aborted) cancel()
          else signal.addEventListener('abort', cancel, { once: true })
        })])
      } finally {
        if (cancel) signal?.removeEventListener('abort', cancel)
        if (observer) this.observers.delete(observer)
      }
      return this.ready(extras, signal)
    }
    const prepare = async () => {
      try {
        const prior: Environment = JSON.parse(await readFile(path.join(this.cache, 'state.json'), 'utf8'))
        const relativeSource = /^(?:\.\.?[/\\]|~[/\\])/.test(source) && !source.startsWith('~')
        const relative = typeof prior.python === 'string' ? path.relative(this.cache, prior.python).split(path.sep).join('/') : ''
        const managed = /^envs\/[a-f0-9]{24}\/[a-f0-9]{32}\/(?:bin\/python|Scripts\/python\.exe)$/.test(relative)
        if (matches(prior) && managed && (!relativeSource || prior.sourceCwd === this.cwd) && await exists(prior.python)) {
          // A copied or damaged cache can claim the right version. Verify the
          // interpreter once before pinning this generation for the session.
          if (await verify(prior)) return prior
        }
      } catch { signal?.throwIfAborted() }
      if (!install) throw unavailable()
      this.progress('Checking Python for TrajViz setup…')
      let host: string[] | undefined
      if (!this.options.python) {
        try { await this.execute(['uv', '--version'], signal, 10_000, 65536, true); host = ['uv', 'run', '--no-project', '--python', '>=3.11', '--', 'python', '-I'] } catch { signal?.throwIfAborted() }
      }
      if (!host) {
        for (const candidate of this.options.python ? [this.options.python] : PYTHON_CANDIDATES) {
          try {
            const probe = await this.execute<{ ok: boolean }>(
              [candidate, '-I', '-c', 'import json,sys; print(json.dumps({"ok": sys.version_info >= (3,11)}))'], signal, 10_000, 65536)
            if (!probe.ok) continue
            host = [candidate, '-I']; break
          } catch { signal?.throwIfAborted() }
        }
      }
      if (!host) throw new Error('Install uv or Python 3.11+, or set the plugin python option.')
      const local = !/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[^\]]*\])?(?:[<>=!~; @].*)?$/.test(source) && !/^[a-z+]+:\/\//i.test(source)
      const request = { cache: this.cache, source, installSource: source.replace(/^~(?=[/\\])/, homedir()), local, pythonOption, uv: host[0] === 'uv' ? 'uv' : null, extras }
      const installed = await this.execute<Environment>([...host, path.join(this.bridge, 'bootstrap.py'), '--request', JSON.stringify(request)], signal, 600_000, 65536)
      if (!matches(installed)) throw new Error('TrajViz setup returned an incompatible environment. Check trajvizSource and reload the plugin.')
      return installed
    }
    // Doctor neither initiates nor waits for a potentially long-running installer.
    if (!install) return prepare()
    this.preparing = prepare()
    try { this.environment = await this.preparing; return this.environment } finally {
      this.preparing = undefined
      this.phase = undefined
      if (observer) this.observers.delete(observer)
    }
  }
  async argv(args: readonly string[], signal?: AbortSignal, extras: string[] = []): Promise<string[]> {
    const env = await this.ready(extras, signal, args[0] !== 'doctor')
    return [env.python, '-I', path.join(this.bridge, 'trajviz_obs_cli.py'), ...(process.platform === 'win32' ? [] : ['--host-parent',String(process.pid)]),
      ...(this.protectedInputs?.() ?? []).map(file => `--host-input=${file}`), ...args]
  }
  async run<T>(args: readonly string[], signal?: AbortSignal, timeout = 120_000): Promise<T> { return this.execute<T>(await this.argv(args, signal), signal, timeout) }
  /** Telemetry can reuse an initialized runtime, but never installs one. */
  telemetryPython(): string | undefined {
    if (this.environment) return this.environment.python
    const configured = this.options.python && findExecutable(this.options.python, this.cwd)
    if (configured) return configured
    for (const name of PYTHON_CANDIDATES) {
      const interpreter = findExecutable(name, homedir())
      if (interpreter) return interpreter
    }
  }
  close(): void { this.closed = true; for (const child of this.children) stopChild(child) }
}

/** Resolve interpreters on Node and Bun without invoking a shell. */
function findExecutable(name: string, cwd: string): string | undefined {
  const suffixes = process.platform === 'win32' ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD').split(';')] : ['']
  const candidates = name.includes('/') || name.includes('\\') ? [path.resolve(cwd, name)] : (runtimeEnv().PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.resolve(cwd, dir, name))
  for (const candidate of candidates) for (const suffix of suffixes) {
    const file = candidate + suffix
    try { accessSync(file, constants.X_OK); return file } catch { /* Try the next interpreter. */ }
  }
}
