/** Explicitly installed execution plugin. The read-only /obs plugin never imports this module. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import type { HostPlugin, HostToolContext } from './host'

const relativeFile = z.string().min(1).max(512).refine(value =>
  !path.isAbsolute(value) && !/[\\*?\0]/.test(value) &&
  value.split('/').every(part => part !== '' && part !== '.' && part !== '..'))
const configuration = z.object({
  workspace: z.string().refine(path.isAbsolute),
  node: z.string().refine(path.isAbsolute),
  policy: z.enum(['single', 'all']).default('all'),
  files: z.array(relativeFile).min(1).max(128),
  timeoutMs: z.number().int().min(100).max(60_000).default(10_000),
  suites: z.array(z.object({
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,47}$/),
    path: relativeFile,
    tests: z.number().int().min(1).max(10_000),
    sha256: z.string().regex(/^[a-f0-9]{64}$/)
  }).strict()).min(2).max(8)
}).strict()
type Plan = z.infer<typeof configuration>
type Suite = Plan['suites'][number]
type Receipt = {
  name: string, status: 'passed' | 'failed' | 'incomplete', passed: number, total: number, failed: number,
  exit: number | null, duration_ms: number, reason: string
}
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

async function snapshot(root: string, plan: Plan) {
  const files = new Map<string, Buffer>()
  let remaining = 8 * 1024 * 1024
  for (const name of [...plan.files, ...plan.suites.map(s => s.path)]) {
    const source = path.join(root, name)
    const stat = await lstat(source)
    if (!stat.isFile() || stat.size > remaining || await realpath(source) !== source)
      throw new Error('Invalid validation input')
    const bytes = await readFile(source)
    remaining -= bytes.length
    if (remaining < 0) throw new Error('Validation snapshot too large')
    files.set(name, bytes)
  }
  for (const suite of plan.suites)
    if (digest(files.get(suite.path)!) !== suite.sha256) throw new Error('Unapproved test revision')
  const revision = digest(JSON.stringify([...files].map(([name, bytes]) => [name, digest(bytes)])))
  return { revision, files }
}

function incomplete(name: string, reason: string, duration_ms = 0): Receipt {
  return { name, reason, status: 'incomplete', exit: null, total: 0, passed: 0, failed: 0, duration_ms }
}

/** Recognize only complete flat Node TAP. No shell, arbitrary commands, nested plans or partial green suites. */
function parse(suite: Suite, output: string, exit: number, ms: number): Receipt {
  const unknown = incomplete(suite.name, 'inconsistent_tap', ms)
  const lines = output.trimEnd().split(/\r?\n/)
  const results = lines.filter(line => /^(not )?ok /.test(line))
  const failed = results.filter(line => line.startsWith('not ok ')).length
  const passed = results.length - failed
  const footer = [`1..${suite.tests}`, `# tests ${suite.tests}`, '# suites 0', `# pass ${passed}`,
    `# fail ${failed}`, '# cancelled 0', '# skipped 0', '# todo 0']
  if (lines[0] !== 'TAP version 13' || !/^# duration_ms \d+(\.\d+)?$/.test(lines.at(-1) || '') ||
      results.length !== suite.tests || exit !== Number(failed > 0) ||
      footer.some((v, i) => lines[lines.length - 9 + i] !== v) ||
      lines.slice(1, -9).some(line => /^(TAP version|\d+\.\.|Bail out!|# (?:tests|suites|pass|fail|skipped|cancelled|todo) )/.test(line)) ||
      results.some((line, i) => !line.replace(/^not /, '').startsWith(`ok ${i + 1} - `) || /# (?:SKIP|TODO)\b/i.test(line)))
    return unknown
  // Infrastructure errors and timeouts do not establish a behavioral failure.
  if (failed && lines.filter(line => line === "  code: 'ERR_ASSERTION'").length !== failed) return unknown
  return { name: suite.name, status: failed ? 'failed' : 'passed', passed, total: suite.tests,
    failed, exit, duration_ms: ms, reason: 'test_counts' }
}

async function runSuite(plan: Plan, suite: Suite, files: Map<string, Buffer>, signal?: AbortSignal): Promise<Receipt> {
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'trajviz-test-'))
  try {
    for (const [name, data] of files) {
      const target = path.join(root, name)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, data, { flag: 'wx', mode: 0o400 })
    }
    const args = ['--permission', '--allow-fs-read=' + root, '--test', '--test-isolation=none',
      '--test-reporter=tap', './' + suite.path]
    return await new Promise<Receipt>(resolve => {
      execFile(plan.node, args, {
        cwd: root, env: { TZ: 'UTC', LANG: 'C' }, encoding: 'utf8', signal, timeout: plan.timeoutMs,
        killSignal: 'SIGKILL', maxBuffer: 1024 * 1024
      }, (error, stdout) => {
        if (error && error.code !== 1) {
          resolve(incomplete(suite.name, signal?.aborted ? 'cancelled' : 'runner_error', elapsed()))
        } else resolve(parse(suite, stdout, error ? 1 : 0, elapsed()))
      })
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const validation: HostPlugin = async (context, options) => {
  const plan = configuration.parse(options)
  const root = await realpath(context.directory)
  const names = plan.suites.map(s => s.name)
  const paths = [...plan.files, ...plan.suites.map(s => s.path)]
  if (root !== await realpath(plan.workspace) || new Set(names).size !== names.length ||
      new Set(paths).size !== paths.length) throw new Error('Invalid validation plan or workspace')
  const choose = z.object({ suite: z.enum(names as [string, ...string[]]) }).strict()
  // Only an unfinished single-suite round can contribute to a later tool call.
  const pending = new Map<string, {revision: string, results: Receipt[]}>()
  async function validate(args: unknown, ctx: HostToolContext) {
    const input = choose.parse(args)
    if (!ctx.sessionID || ctx.abort?.aborted || (ctx.directory && await realpath(ctx.directory) !== root))
      throw new Error('No active validation session for this workspace')
    const prior = pending.get(ctx.sessionID)
    pending.delete(ctx.sessionID)
    const { files, revision } = await snapshot(root, plan)
    const suites = prior?.revision === revision ? prior.results.filter(r => r.name !== input.suite) : []
    const executed: string[] = []
    for (const suite of plan.suites) {
      if (plan.policy === 'single' && suite.name !== input.suite) continue
      if (ctx.abort?.aborted) throw new Error('Validation cancelled')
      const result = await runSuite(plan, suite, files, ctx.abort)
      suites.push(result)
      executed.push(suite.name)
    }
    if (ctx.abort?.aborted || (await snapshot(root, plan)).revision !== revision)
      throw new Error('Validation cancelled or source changed')
    const remaining = names.filter(n => !suites.some(s => s.name === n))
    const status = suites.some(s => s.status === 'failed') ? 'failed' :
      remaining.length || suites.some(s => s.status !== 'passed') ? 'incomplete' : 'passed'
    if (remaining.length && !suites.some(s => s.status === 'incomplete')) {
      if (pending.size >= 64) pending.delete(pending.keys().next().value!)
      pending.set(ctx.sessionID, { revision, results: suites })
    }
    return JSON.stringify({ schema: 'trajviz.validation.v1', policy: plan.policy, revision, status,
      required: names, executed, remaining, suites })
  }
  let queue = Promise.resolve()
  return {
    // Do not combine checks across user turns, even when the files happen to match.
    'chat.message'(input) {
      queue = queue.then(() => {
        if (typeof input.sessionID === 'string') pending.delete(input.sessionID)
        else pending.clear()
      })
      return queue
    },
    tool: { run_validation: {
      description: 'Run approved tests for the specified suite. The host may also run other required suites. Inspect remaining before requesting another suite.',
      args: choose.shape,
      execute(args, ctx) {
        const next = queue.then(() => validate(args, ctx))
        queue = next.then(() => {}, () => {})
        return next
      }
    } }
  }
}
export default validation
