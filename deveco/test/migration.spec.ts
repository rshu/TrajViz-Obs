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
