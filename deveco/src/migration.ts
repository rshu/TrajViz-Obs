/** Optional, host-configured HomeTrans checks. The default observer never imports this entry. */
import { execFile } from 'node:child_process'
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import type { HostPlugin, HostToolContext } from './host'
import { automatic, boundaries } from './migration-boundaries'
import { checkpoint, hash, type Phase, type Status } from './migration-checkpoint'
import { environmentConfig, inspectEnvironment } from './migration-environment'
import { assessPrecheck, type PrecheckResult } from './migration-precheck'
import validation from './validation'
import { configuration, relativeFile } from './validation-plan'

const names = z.array(relativeFile).max(128).refine(files => new Set(files).size === files.length)
const absolute = z.string().refine(value => path.isAbsolute(value) && !value.includes('\0'))
const config = z.object({
  workspace: absolute,
  outputDir: absolute,
  runId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/),
  environment: environmentConfig,
  automatic: automatic.optional(),
  platformRequests: names.default([]),
  checks: z.object({
    node: absolute,
    commandlineTools: absolute,
    changed: names.refine(list => list.length > 0),
    timeoutMs: z.number().int().min(100).max(120_000).default(30_000),
    validation: configuration.pick({ files: true, suites: true, timeoutMs: true }).optional()
  }).strict().optional()
}).strict()
type Config = z.infer<typeof config>
type Checks = NonNullable<Config['checks']>

async function readInput(source: string, limit: number) {
  const stat = await lstat(source)
  if (!stat.isFile() || stat.size > limit || await realpath(source) !== source)
    throw new Error('Invalid migration input')
  const bytes = await readFile(source)
  if (bytes.length > limit) throw new Error('Oversized migration input')
  return bytes
}

const api = z.union([z.number().int().positive().max(999), z.string().regex(/^[1-9]\d{0,2}$/).transform(Number)])
const query = z.object({ api_level: api.optional(), api_version: api.optional() })

// HomeTrans scans the project beyond the declared change list. Include source,
// checker modules and configuration in the before/after comparison as well.
async function scanInputs(root: string, checks: Checks) {
  const files = new Set([...checks.changed, ...(checks.validation?.files ?? []),
    ...(checks.validation?.suites.map(s => s.path) ?? [])])
  const skipped = new Set(['node_modules', 'oh_modules', 'build', '.cache', '.git'])
  const folders = [root]
  let budget = 32_768
  while (folders.length) {
    const dir = folders.pop()!
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (--budget < 0) throw new Error('Too many migration inputs')
      if (skipped.has(entry.name)) continue
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) folders.push(file)
      else if (/\.(?:ets|ts|json5?|mjs)$/.test(entry.name)) files.add(path.relative(root, file))
    }
  }
  return [...files].sort()
}

async function inspect(root: string, plan: Config, phase: Phase) {
  const environment = await inspectEnvironment(root, plan.environment)
  const requests = []
  const inputs = []
  for (const file of plan.platformRequests) {
    try {
      const bytes = await readInput(path.join(root, file), 1024 * 1024)
      inputs.push([file, hash(bytes)])
      const q = query.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
      const level = q.api_level ?? q.api_version
      if (!level || (q.api_version && q.api_version !== level)) throw new Error('Ambiguous API')
      requests.push({ file, api: level })
    } catch {
      requests.push({ file, api: null })
    }
  }
  const platform = !requests.length ? 'not_requested' :
    requests.some(q => q.api && environment.targetApi && q.api !== environment.targetApi) ? 'blocked' :
    requests.some(q => !q.api || !environment.targetApi) ? 'incomplete' : 'passed'
  let sourceKnown = true
  if (phase !== 'preflight' && plan.checks) {
    const manifest = path.join(plan.checks.commandlineTools, 'sdk/default/openharmony/ets/oh-uni-package.json')
    if (await realpath(manifest) !== plan.environment.sdkManifest)
      throw new Error('Precheck and environment must use the same SDK')
    const files = await scanInputs(root, plan.checks)
    let remaining = 32 * 1024 * 1024
    for (const name of files) {
      try {
        const bytes = await readInput(path.join(root, name), remaining)
        remaining -= bytes.length
        inputs.push([name, hash(bytes)])
      } catch {
        sourceKnown = false
        inputs.push([name, null])
        if (remaining <= 0) break
      }
    }
  }
  const revision = hash(JSON.stringify([environment.fingerprint, inputs, phase === 'preflight' ? null : plan.checks]))
  return { environment, requests, platform, sourceKnown, revision } as const
}

async function scan(root: string, entry: string, checks: Checks, signal?: AbortSignal) {
  const folder = await mkdtemp(path.join(await realpath(tmpdir()), 'trajviz-precheck-'))
  try {
    const args = [path.join(root, entry), 'run', '--project-root', root, '--output-dir', folder,
      '--commandline-tools', checks.commandlineTools, '--profile', 'arkts-diff,codelinter-diff', '--debug-artifact']
    const result = await new Promise<{ stdout: string, stderr: string, exit: number | null }>(resolve => {
      execFile(checks.node, args, {
        cwd: root, encoding: 'utf8', signal, timeout: checks.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
        env: { HOME: folder, TZ: 'UTC', LANG: 'C', PATH: [path.dirname(checks.node), '/usr/bin', '/bin'].join(path.delimiter) }
      }, (error, stdout, stderr) => resolve({ stdout, stderr, exit: !error ? 0 : error.code === 1 ? 1 : null }))
    })
    const runs = (await readdir(folder)).filter(f => /^run-[a-f0-9]{32}$/.test(f))
    const run = runs.length === 1 ? runs[0] : undefined
    let artifact: unknown
    if (run) {
      try {
        const file = path.join(folder, run, 'hmos-precheck-debug.json')
        artifact = JSON.parse((await readInput(file, 8 * 1024 * 1024)).toString('utf8'))
      } catch { /* A missing, linked or malformed artifact cannot support a pass. */ }
    }
    return assessPrecheck({ ...result, changed: checks.changed, projectRoot: root, expectedRunId: run?.slice(4), artifact })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

type Tests = {
  status: 'passed' | 'failed' | 'incomplete'
  revision?: string
  suites: { name: string, status: string, passed: number, failed: number, total: number, reason: string }[]
}
function verdict(statuses: Status[]) {
  const priority: Status[] = ['failed', 'blocked', 'incomplete', 'review']
  return priority.find(value => statuses.includes(value)) ?? 'passed'
}

const migration: HostPlugin = async (context, options) => {
  const plan = config.parse(options)
  const root = await realpath(context.directory)
  const output = await realpath(plan.outputDir)
  const runDir = path.join(output, plan.runId)
  if (root !== await realpath(plan.workspace) || runDir === root || runDir.startsWith(root + path.sep) ||
      root.startsWith(runDir + path.sep) ||
      !(await lstat(output)).isDirectory()) throw new Error('Invalid migration workspace or output directory')
  const { checks } = plan
  if (!checks && (plan.automatic?.implementation || plan.automatic?.review))
    throw new Error('Automatic implementation and review require a host check plan')
  const tests = checks?.validation
  const runner = tests && checks ? await validation(context, {
    ...tests, node: checks.node, workspace: root, policy: 'all'
  }) : undefined
  const choose = z.object({
    phase: checks ? z.enum(['preflight', 'implementation', 'review']) : z.literal('preflight')
  }).strict()

  async function run(args: unknown, ctx: HostToolContext) {
    const { phase } = choose.parse(args)
    const cancelled = () => {
      if (ctx.abort?.aborted) throw new Error('Migration check cancelled')
    }
    if (!ctx.sessionID || (ctx.directory && await realpath(ctx.directory) !== root))
      throw new Error('No active migration session for this workspace')
    cancelled()
    const start = await inspect(root, plan, phase)
    const { revision, environment, requests, platform, sourceKnown } = start
    const statuses: Status[] = [environment.status]
    if (platform !== 'not_requested') statuses.push(platform)
    if (!sourceKnown) statuses.push('incomplete')
    let precheck: PrecheckResult | undefined
    let validationResult: Tests | undefined
    if (checks && phase !== 'preflight' && verdict(statuses) === 'passed') {
      cancelled()
      precheck = await scan(root, plan.environment.precheckEntry, checks, ctx.abort)
      statuses.push(precheck.status)
      cancelled()
      // Keep the independent verdict even if the static check needs review.
      if (runner && tests) {
        try {
          const raw = await runner.tool!.run_validation!.execute({ suite: tests.suites[0]!.name }, ctx)
          const receipt: Tests = JSON.parse(raw)
          validationResult = {
            status: receipt.status, revision: receipt.revision,
            suites: receipt.suites.map(({ name, status, passed, failed, total, reason }) =>
              ({ name, status, passed, failed, total, reason }))
          }
        } catch {
          validationResult = { status: 'incomplete', suites: [] }
        }
        statuses.push(validationResult.status)
      }
    }
    const end = await inspect(root, plan, phase)
    cancelled()
    if (end.revision !== revision) throw new Error('Migration inputs changed during verification')
    const status = verdict(statuses)
    const id = await checkpoint(output, {
      runId: plan.runId, workspace: hash(root), phase, revision, status,
      evidence: {
        environment: environment.status, platform, precheck: precheck?.status ?? 'not_run',
        tests: validationResult?.status ?? 'not_run',
        details: { environment, requests, sourceKnown, precheck, tests: validationResult }
      }
    })
    // Do not put raw compiler logs, prompt text, paths or timestamps in the next request.
    return {
      schema: 'trajviz.migration.v1', phase, status, checkpoint: id, final_gate: 'pending',
      target_api: environment.targetApi, installed_api: environment.installedApi, setup: environment.status,
      issues: [...environment.issues, ...(sourceKnown ? [] : ['source_unavailable']),
        ...(platform === 'blocked' ? ['request_api_mismatch'] : platform === 'incomplete' ? ['request_api_unknown'] : [])],
      platform, request_apis: requests.map(q => q.api),
      precheck: precheck ? { status: precheck.status, reason: precheck.reason, checked: precheck.checked,
        uncovered: precheck.uncovered.length, suppressed: precheck.suppressed } : 'not_run',
      tests: validationResult ? { status: validationResult.status, suites: validationResult.suites } : 'not_run'
    } as const
  }
  let queue = Promise.resolve()
  function schedule(args: unknown, ctx: HostToolContext) {
    const next = queue.then(() => run(args, ctx))
    queue = next.then(() => {}, () => {})
    return next
  }
  if (plan.automatic) {
    return boundaries(context.client, root, plan.automatic, (phase, ctx) => schedule({ phase }, ctx))
  }
  return { tool: { migration_check: {
    description: 'Check the configured HomeTrans phase and record its evidence. Preflight checks setup and API alignment only. Final approval stays pending.',
    args: choose.shape,
    async execute(args, ctx) {
      return JSON.stringify(await schedule(args, ctx))
    }
  } } }
}
export default migration
