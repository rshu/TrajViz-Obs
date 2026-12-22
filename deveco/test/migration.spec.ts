import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import migration from '../src/migration.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
const ctx = { sessionID: 'session-a' }
const preflight = { phase: 'preflight' }
const review = { phase: 'review' }
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

async function fixture(program = 'console.log(JSON.stringify({ok:true}))') {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'migration-')))
  roots.push(dir)
  const root = path.join(dir, 'project')
  const outputDir = path.join(dir, 'output')
  const runId = 'example'
  const history = path.join(outputDir, runId)
  const commandlineTools = path.join(dir, 'sdk-tools')
  const sdkManifest = path.join(commandlineTools, 'sdk/default/openharmony/ets/oh-uni-package.json')
  const entry = 'tools/index.mjs'
  const put = async (file: string, text: string) => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, text)
  }
  const set = (file: string, text: string) => put(path.join(root, file), text)
  const query = (name: string, body: object) => set(name, JSON.stringify(body))
  await mkdir(outputDir)
  await put(sdkManifest, JSON.stringify({ apiVersion: 26, platformVersion: '26.0.0', path: 'ets' }))
  await set('build-profile.json5', "{app:{products:[{name:'default',targetSdkVersion:26,compatibleSdkVersion:26}]}}")
  await set(entry, program)
  for (const file of ['tools/core/sdk_context.mjs', 'tools/backends/project_integrity.mjs',
    'node_modules/jsonc-parser/index.js', 'Index.ets', 'Other.ets']) await set(file, '// fixture')
  await query('node_modules/jsonc-parser/package.json', { name: 'jsonc-parser', main: 'index.js' })
  await query('request.json', { api_level: 26, task_excerpt: 'do not echo me' })
  const plan = { workspace: root, outputDir, runId,
    environment: { sdkManifest, product: 'default', precheckEntry: entry },
    platformRequests: ['request.json'] }
  const checks = { node: Bun.which('node')!, commandlineTools, changed: ['Index.ets'] }
  const open = async (options: Record<string, unknown> = {}) => {
    const hooks = await migration({ client: {} as any, directory: root }, { ...plan, ...options })
    return hooks.tool!.migration_check!.execute
  }
  const list = () => readdir(history)
  const manifest = path.join(history, 'pipeline-manifest.md')
  return { root, outputDir, history, manifest, set, query, open, list, checks, plan, dir, sdkManifest }
}

test('preflight checks the actual request file and records facts without executing workspace scripts', async () => {
  const f = await fixture('throw Error("preflight must not execute scripts")')
  const run = await f.open()
  const full = await run(preflight, ctx)
  const a = JSON.parse(full)
  expect(a).toMatchObject({ status: 'passed', platform: 'passed', request_apis: [26], precheck: 'not_run',
    tests: 'not_run', final_gate: 'pending' })
  expect(full).not.toContain(f.root)
  const receipt = await readFile(path.join(f.history, a.checkpoint + '.json'), 'utf8')
  expect(receipt).not.toContain('do not echo me')
  expect(JSON.parse(receipt).event.evidence.details.environment.installedApi).toBe(26)
  await f.query('request.json', { api_level: 22 })
  const b = JSON.parse(await run(preflight, ctx))
  expect(b).toMatchObject({ status: 'blocked', platform: 'blocked', target_api: 26, request_apis: [22] })
  expect(b.checkpoint).not.toBe(a.checkpoint)
  expect((await f.list()).length).toBe(3)
  for (const body of [{}, { api_level: false }, { api_level: 26, api_version: 22 }]) {
    await f.query('request.json', body)
    expect(JSON.parse(await run(preflight, ctx)).status).toBe('incomplete')
  }
  await f.query('request.json', { api_version: '26' })
  expect(JSON.parse(await run(preflight, ctx)).status).toBe('passed')
})

test('duplicate events from concurrent calls and a restart reconstruct one receipt and the same manifest', async () => {
  const f = await fixture()
  const run = await f.open()
  const result = await Promise.all([run(preflight, ctx), run(preflight, ctx), run(preflight, ctx)])
  expect(new Set(result).size).toBe(1)
  const before = await readFile(f.manifest, 'utf8')
  expect(before).toContain('Final approval remains pending')
  await rm(f.manifest)
  const again = await f.open()
  expect(await again(preflight, {sessionID: 'session-b'})).toBe(result[0]!)
  expect(await readFile(f.manifest, 'utf8')).toBe(before)
  expect((await f.list()).length).toBe(2)
  const record = path.join(f.history, JSON.parse(result[0]!).checkpoint + '.json')
  const tampered = JSON.parse(await readFile(record, 'utf8'))
  tampered.final_gate = 'passed'
  await writeFile(record, JSON.stringify(tampered))
  await expect(run(preflight, ctx)).rejects.toThrow()
  expect(await readFile(f.manifest, 'utf8')).toBe(before)
})

test('protects the workspace, caller, paths and host-owned outputs', async () => {
  const f = await fixture()
  const run = await f.open()
  for (const bad of [review, { phase: 'preflight', status: 'passed' }, { phase: 'review', command: 'whoami' }])
    await expect(run(bad, ctx)).rejects.toThrow()
  await expect(run(preflight, { sessionID: '' })).rejects.toThrow()
  await expect(run(preflight, { ...ctx, abort: AbortSignal.abort() })).rejects.toThrow()
  await expect(run(preflight, { ...ctx, directory: f.dir })).rejects.toThrow()
  for (const overrides of [{ outputDir: f.root }, { outputDir: f.dir, runId: 'project' }, { runId: '../x' },
    { workspace: f.outputDir }, { platformRequests: ['../secret'] }])
    await expect(f.open(overrides)).rejects.toThrow()
  await chmod(f.root, 0o700)
  await symlink(f.root, f.history)
  await expect(run(preflight, ctx)).rejects.toThrow()
  await rm(f.history)
  await mkdir(f.history, { mode: 0o700 })
  await writeFile(f.manifest, 'user content')
  await expect(run(preflight, ctx)).rejects.toThrow()
  expect(await readFile(f.manifest, 'utf8')).toBe('user content')
})

test('preflight blocks execution for wrong API or missing source, and compact success alone is insufficient', async () => {
  const f = await fixture()
  const run = await f.open({ checks: f.checks })
  await f.query('request.json', { api_level: 22 })
  expect(JSON.parse(await run(review, ctx))).toMatchObject({ status: 'blocked', precheck: 'not_run', tests: 'not_run' })
  await f.query('request.json', { api_level: 26 })
  expect(JSON.parse(await run(review, ctx))).toMatchObject({
    status: 'incomplete', precheck: { status: 'incomplete', reason: 'missing_or_invalid_artifact' } })
  await rm(path.join(f.root, 'Index.ets'))
  expect(JSON.parse(await run(review, ctx))).toMatchObject({ status: 'incomplete', precheck: 'not_run' })
})

test('rejects changed scan inputs and a different SDK even after a successful setup', async () => {
  const f = await fixture("import { writeFileSync } from 'node:fs'; writeFileSync('Other.ets','changed'); console.log('{}')")
  const run = await f.open({ checks: f.checks })
  await expect(run(review, ctx)).rejects.toThrow('inputs changed')
  await rm(f.sdkManifest)
  await symlink(path.join(f.root, 'request.json'), f.sdkManifest)
  await expect(run(review, ctx)).rejects.toThrow('same SDK')
  expect(await readdir(f.outputDir)).toEqual([])
})

test('an independent failure stays visible even when another suite passes and the static report is incomplete', async () => {
  const f = await fixture()
  const suites = []
  for (const name of ['independent', 'project']) {
    const text = "import test from 'node:test'; import assert from 'node:assert/strict'; test('example',()=>assert.ok(" +
      String(name === 'project') + '))'
    await f.set(name + '.mjs', text)
    suites.push({ name, path: name + '.mjs', tests: 1, sha256: sha(text) })
  }
  const run = await f.open({ checks: { ...f.checks, validation: { files: ['Index.ets'], suites } } })
  const result = JSON.parse(await run(review, ctx))
  expect(result).toMatchObject({ status: 'failed', tests: { status: 'failed' }, final_gate: 'pending' })
  expect(result.tests.suites.map((s: any) => s.status)).toEqual(['failed', 'passed'])
  expect(JSON.parse(await run(review, ctx))).toEqual(result)
  await f.set('independent.mjs', 'throw Error("unapproved")')
  expect(JSON.parse(await run(review, ctx)).tests.status).toBe('incomplete')
})

async function workflow() {
  const f = await fixture()
  const parent = { id: 'parent', directory: f.root }
  const child = { id: 'child', directory: f.root, parentID: parent.id }
  const last = { role: 'assistant', agent: 'planner', sessionID: child.id, finish: 'stop', time: { completed: Date.now() } }
  const message = { info: last }
  const sessions = {
    async get({ path }: { path: {id: string} }) { return { data: path.id === parent.id ? parent : child } },
    async messages() { return { data: [message] } }
  }
  const context = { client: { session: sessions }, directory: f.root }
  const automatic = { preflight: 'planner', implementation: 'coder', review: 'reviewer' }
  const open = (mapping: object, checks?: object) => migration(context, { ...f.plan, checks, automatic: mapping })
  const hooks = await open(automatic, f.checks)
  const call = { tool: 'task', sessionID: parent.id, callID: 'c1' }
  const args = { subagent_type: 'planner' }
  const before = async (extra: object = {}) => {
    await hooks['tool.execute.before']!(call, { args: { ...args, ...extra } })
    last.time.completed = Date.now()
  }
  const after = async (meta: object = {}, arg: object = {}, input: object = {}) => {
    const output = {
      output: 'unchanged task result',
      metadata: { parentSessionId: parent.id, sessionId: child.id, ...meta } as Record<string, any>
    }
    await hooks['tool.execute.after']!({ ...call, args: { ...args, ...arg }, ...input }, output)
    return output
  }
  return { ...f, open, hooks, parent, child, last, before, after, sessions, args }
}

test('a completed foreground delegation carries the check back in its result with no dedicated model tool', async () => {
  const f = await workflow()
  expect(f.hooks.tool).toBeUndefined()
  await f.before()
  const first = await f.after()
  const proof = first.metadata.trajvizMigration
  expect(proof).toMatchObject({ phase: 'preflight', status: 'passed', final_gate: 'pending' })
  expect(first.output).toStartWith('unchanged task result')
  expect(first.output).toContain('Migration check · preflight')
  expect(first.output).not.toContain(proof.checkpoint)
  expect(first.metadata.sessionId).toBe(f.child.id)
  expect(await f.list()).toContain(proof.checkpoint + '.json')
  expect((await f.after()).metadata.trajvizMigration).toBeUndefined()

  // A resumed session gets fresh checks, even if an earlier state succeeded.
  await f.query('request.json', { api_level: 22 })
  await f.before()
  const second = await f.after()
  expect(second.output).toContain('request_api_mismatch')
  expect(second.metadata.trajvizMigration.status).toBe('blocked')
  for (const [role, phase] of [['coder', 'implementation'], ['reviewer', 'review']] as const) {
    f.last.agent = f.args.subagent_type = role
    await f.before()
    expect((await f.after()).metadata.trajvizMigration).toMatchObject({ phase, status: 'blocked', tests: 'not_run' })
  }
  expect((await f.list()).length).toBe(5)
})

test('unconfirmed identities, cancelled sessions and unrelated calls do not trigger automatic checks', async () => {
  const f = await workflow()
  const unchanged = 'unchanged task result'
  expect((await f.after()).output).toBe(unchanged)
  await f.before({ run_in_background: true })
  expect((await f.after()).output).toBe(unchanged)
  for (const meta of [{ sessionID: 'different' }, { parentSessionId: 'x' }, { sessionId: 'parent' },
    { cancelled: true }, { background: true }, { sessionId: '' }]) {
    await f.before()
    expect((await f.after(meta)).output).toBe(unchanged)
  }
  for (const change of [{ tool: 'bash' }, { sessionID: 'other' }, { callID: 'other' }]) {
    await f.before()
    expect((await f.after({}, {}, change)).output).toBe(unchanged)
  }
  await f.before()
  expect((await f.after({}, { subagent_type: 'coder' })).output).toBe(unchanged)
  for (const change of [{ parentID: 'other' }, { directory: f.outputDir }, { fork: true }]) {
    const previous = f.sessions.get
    f.sessions.get = async input => {
      const r = await previous(input)
      return { data: input.path.id === 'child' ? { ...r.data, ...change } : r.data }
    }
    await f.before()
    expect((await f.after()).output).toBe(unchanged)
    f.sessions.get = previous
  }
  for (const change of [{ finish: 'length' }, { error: {name: 'aborted'} }, { time: { completed: 1 } },
    { sessionID: 'other' }, { agent: 'reviewer' }, { role: 'user' }]) {
    f.sessions.messages = async () => ({ data: [{ info: { ...f.last, ...change } }] })
    await f.before()
    expect((await f.after()).output).toBe(unchanged)
  }
  expect(await readdir(f.outputDir)).toEqual([])
})

test('workflow configuration rejects ambiguous mappings and unavailable checks', async () => {
  const f = await workflow()
  for (const options of [{}, { review: 'reviewer' }, { preflight: 'planner', implementation: 'planner' },
    { preflight: '*' }, { onIdle: true }]) await expect(f.open(options)).rejects.toThrow()
  expect((await f.open({ preflight: 'planner' })).tool).toBeUndefined()
})

test('hook failures preserve the task answer and never leak errors or reuse a pass', async () => {
  const f = await workflow()
  await f.before()
  await f.after()
  f.sessions.messages = async () => { throw new Error('private provider details') }
  await f.before()
  const missing = await f.after()
  expect(missing.output).toStartWith('unchanged task result')
  expect(missing.metadata.trajvizMigration.status).toBe('incomplete')
  expect(missing.metadata.trajvizMigration.checkpoint).toBeUndefined()
  expect(JSON.stringify(missing)).not.toContain('private provider details')
  await f.before()
  await f.hooks.dispose!()
  expect((await f.after()).metadata.trajvizMigration).toBeUndefined()
  expect((await f.list()).length).toBe(2)
})
