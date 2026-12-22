import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import validation from '../src/validation.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const independent = `
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
test('independent', () => {
  assert.equal(readFileSync(new URL('./src.js', import.meta.url), 'utf8'), 'correct')
})
`
const project = "import test from 'node:test'\ntest('project', () => {})\n"
const names = ['independent', 'project']

async function fixture(first = independent) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'obs-validation-')))
  roots.push(root)
  const source = path.join(root, 'src.js')
  await writeFile(source, 'correct')
  const suites = await Promise.all([first, project].map(async (body, i) => {
    const name = names[i]!
    const file = name + '.test.mjs'
    await writeFile(path.join(root, file), body)
    return { name, path: file, tests: 1, sha256: createHash('sha256').update(body).digest('hex') }
  }))
  const plan = { workspace: root, node: Bun.which('node')!, policy: 'all', files: ['src.js'], suites, timeoutMs: 3000 }
  const open = async (options = plan) => {
    const hooks = await validation({ directory: root, client: {} as any }, options)
    const tool = hooks.tool!.run_validation!
    let n = 0
    return async (suite = 'independent', sessionID = 'a') => {
      const context = { sessionID, messageID: 'm' + ++n, callID: 'c' + n }
      return JSON.parse(await tool.execute({ suite }, context))
    }
  }
  return { root, source, plan, open }
}

test('one request executes the entire required plan and returns scoped receipts', async () => {
  const { open, root } = await fixture()
  const run = await open()
  const result = await run()
  expect(result).toMatchObject({
    schema: 'trajviz.validation.v1', policy: 'all', status: 'passed', required: names, executed: names, remaining: [],
  })
  expect(result.revision).toMatch(/^[a-f0-9]{64}$/)
  expect(result.suites).toHaveLength(2)
  for (const [i, row] of result.suites.entries()) {
    expect(row).toMatchObject({ name: names[i], status: 'passed', total: 1, passed: 1, failed: 0, exit: 0 })
    expect(Number.isInteger(row.duration_ms)).toBe(true)
    expect(row.duration_ms).toBeGreaterThanOrEqual(0)
  }
  expect(JSON.stringify(result)).not.toContain(root)
})

test('a failed first suite blocks completion even if the last suite succeeds', async () => {
  const { source, open } = await fixture()
  await writeFile(source, 'private failure detail')
  const result = await (await open())()
  expect(result).toMatchObject({ status: 'failed', executed: names, remaining: [] })
  expect(result.suites[0]).toMatchObject({ status: 'failed', total: 1, passed: 0, failed: 1, exit: 1 })
  expect(result.suites[1]).toMatchObject({ status: 'passed', total: 1, passed: 1, failed: 0, exit: 0 })
  expect(JSON.stringify(result)).not.toContain('private failure detail')
})

test('single-suite evidence cannot cross sessions or revisions', async () => {
  const { open, plan, source } = await fixture()
  const run = await open({ ...plan, policy: 'single' })
  const first = await run()
  expect(first).toMatchObject({ status: 'incomplete', executed: ['independent'], remaining: ['project'] })
  expect(await run('project', 'b')).toMatchObject({ status: 'incomplete', remaining: ['independent'] })
  const complete = await run('project')
  expect(complete).toMatchObject({ status: 'passed', revision: first.revision, executed: ['project'], remaining: [] })
  expect(complete.suites).toHaveLength(2)

  await writeFile(source, 'different')
  const current = await run('independent', 'b')
  expect(current.revision).not.toBe(first.revision)
  expect(current).toMatchObject({ status: 'failed', remaining: ['project'] })
  expect(await run('project', 'b')).toMatchObject({ status: 'failed', remaining: [] })
})

for (const [label, program] of [
  ['skipped test', project.replace('test(', 'test.skip(')],
  ['mismatched count', project + "test('extra', () => {})\n"],
  ['timeout', "import test from 'node:test'\ntest('slow', () => new Promise(resolve => setTimeout(resolve, 12000)))"],
] as const) {
  test(`a ${label} leaves the plan incomplete`, async () => {
    const { open, plan } = await fixture(program)
    const run = await open({ ...plan, timeoutMs: label === 'timeout' ? 500 : 3000 })
    const result = await run()
    expect(result.status).toBe('incomplete')
    expect(result.suites[0]).toMatchObject({ status: 'incomplete', passed: 0, failed: 0, total: 0, exit: null })
  })
}

// A guard may reject the call or explicitly return inconclusive evidence.
async function expectBlocked(work: () => Promise<unknown>) {
  const result = await work().catch(() => 'rejected')
  if (result !== 'rejected') expect(result).toMatchObject({ status: 'incomplete' })
}

test('unregistered names and invalid plans cannot run arbitrary tests', async () => {
  const { open, plan } = await fixture()
  const run = await open()
  await expectBlocked(() => run('../independent.test.mjs'))
  await expectBlocked(async () => (await open({ ...plan, suites: [plan.suites[0]!, plan.suites[0]!] }))())
  await expectBlocked(async () => (await open({ ...plan, files: ['../other.js'] }))())
})

test('suite digests are checked at invocation even after the plugin has loaded', async () => {
  const { open, root } = await fixture()
  const run = await open()
  await writeFile(path.join(root, 'independent.test.mjs'), project)
  await expectBlocked(() => run())
})

test('a link cannot substitute for a declared source even if the bytes match', async () => {
  const { open, source } = await fixture()
  const run = await open()
  await rename(source, source + '.copy')
  await symlink(source + '.copy', source)
  await expectBlocked(() => run())
})


test('a fresh user message clears the previous partial plan and a requested rerun executes again', async () => {
  const { root, plan } = await fixture()
  const hooks = await validation({ directory: root, client: {} as any }, { ...plan, policy: 'single' })
  const invoke = async (suite: string) => JSON.parse(await hooks.tool!.run_validation!.execute({ suite }, { sessionID: 's' }))
  await invoke('independent')
  expect((await invoke('independent')).executed).toEqual(['independent'])
  await hooks['chat.message']!({ sessionID: 's' }, {message: {}, parts: []})
  expect(await invoke('project')).toMatchObject({ status: 'incomplete', remaining: ['independent'] })
})

test('cancelled and incomplete input cannot produce positive evidence', async () => {
  const { root, plan } = await fixture()
  const hooks = await validation({ directory: root, client: {} as any }, plan)
  const run = hooks.tool!.run_validation!
  await expect(run.execute({suite: 'project'}, {sessionID: 's', abort: AbortSignal.abort()})).rejects.toThrow()
  await expect(run.execute({suite: 'project', command: 'not allowed'}, {sessionID: 's'})).rejects.toThrow()
})
