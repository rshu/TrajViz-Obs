import { expect, mock, test } from 'claude-code/testing'
import type { EngineInterface, ProcessRunInit } from 'claude-code'
import { checkUpdateNotice, scheduleUpdateNotice, type UpdateNoticeTrigger } from './lib/update-notice'
import { UPDATE_NOTICE_INTERVAL_MS } from '../shared/update-notice'

const ROOT = '/config/plugins/cache/trajviz-obs/trajviz-obs/1.0.0'
const MARKET = '/config/plugins/marketplaces/trajviz-obs'
const PROJECT = '/project'
const NOW = 1_800_000_000_000
const ID = 'trajviz-obs@trajviz-obs'
const catalog = (version: unknown) => ({ name: 'trajviz-obs', plugins: [{ name: 'trajviz-obs', version }] })
type Response = { ok: boolean; text: string }
type Settings = {
  env?: Record<string, string | undefined>; rows?: unknown; source?: Record<string, unknown>; autoUpdate?: unknown; extra?: unknown;
  root?: string; manifest?: unknown; remote?: unknown; store?: Map<string, unknown>; fail?: string;
  fetch?: () => Promise<Response>;
}

function host(settings: Settings = {}) {
  const root = settings.root ?? ROOT
  const rows = settings.rows ?? [{ id: ID, scope: 'user', version: '1.0.0', installPath: root }]
  const metadata = { source: settings.source ?? { source: 'github', repo: 'rshu/TrajViz-Obs' }, installLocation: MARKET, autoUpdate: settings.autoUpdate }
  const store = settings.store ?? new Map<string, unknown>()
  const state = { now: NOW, remote: settings.remote ?? catalog('1.1.0'), env: settings.env ?? {} }
  const ran: { argv: readonly string[]; init?: ProcessRunInit }[] = [], urls: string[] = [], logs: string[] = []
  const timers: { ms: number; callback: () => void; cancelled: boolean }[] = []
  const $ = {
    plugin: { name: 'trajviz-obs', root },
    session: { cwd: async () => PROJECT },
    env: { get: async (key: string) => key === 'CLAUDE_CONFIG_DIR' ? '/config' : state.env[key] },
    settings: { read: async () => { if (settings.fail === 'settings') throw new Error('PRIVATE host settings'); return settings.extra } },
    clock: {
      now: async () => state.now,
      after: (ms: number, callback: () => void) => {
        if (settings.fail === 'timer') throw new Error('PRIVATE timer unavailable')
        const timer = { ms, callback, cancelled: false }; timers.push(timer)
        return { cancel: () => { timer.cancelled = true } }
      },
    },
    fs: {
      stat: async (path: string) => ({ kind: 'dir', realPath: path, size: 0, mtimeMs: 0, isLink: false }),
      read: async (path: string) => {
        if (settings.fail === 'files') throw new Error('PRIVATE filesystem detail')
        if (path === '/config/plugins/known_marketplaces.json') return JSON.stringify({ 'trajviz-obs': metadata })
        if (path === `${root}/.claude-plugin/plugin.json`) return JSON.stringify(settings.manifest ?? { name: 'trajviz-obs', version: '1.0.0' })
        throw new Error('Unexpected file read')
      },
    },
    store: {
      get: async (key: string) => { if (settings.fail === 'store') throw new Error('PRIVATE store detail'); return store.get(key) },
      set: async (key: string, value: unknown) => { if (settings.fail === 'write') throw new Error('PRIVATE store detail'); store.set(key, value) },
    },
    ui: { log: (text: string) => { logs.push(text) } },
    process: { run: async (argv: readonly string[], init?: ProcessRunInit) => {
      ran.push({ argv, init })
      return { exitCode: settings.fail === 'inventory' ? 1 : 0, stdout: JSON.stringify(rows), stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
    } },
    http: { fetch: async (url: string) => {
      urls.push(url)
      if (settings.fail === 'offline') throw new Error('PRIVATE network error')
      return settings.fetch ? settings.fetch() : { ok: true, text: JSON.stringify(state.remote) }
    } },
  } as unknown as EngineInterface
  return { $, state, store, ran, urls, logs, timers }
}

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !predicate(); i++) await Promise.resolve()
  expect(predicate()).toBe(true)
}

test('update notices only read native inventory and fresh official catalog, then persist a quiet notice', async () => {
  const h = host()
  await checkUpdateNotice(h.$)
  expect(h.ran.map(call => call.argv)).toEqual([['claude', 'plugin', 'list', '--json']])
  expect(h.ran[0]?.init?.timeoutMs).toBe(2000)
  expect(h.urls).toEqual(['https://raw.githubusercontent.com/rshu/TrajViz-Obs/HEAD/.claude-plugin/marketplace.json'])
  expect(h.logs).toEqual(['TrajViz Obs update available 1.1.0 (installed 1.0.0). Run /obs update when ready.'])
  expect([...h.store.values()]).toEqual([{ checkedAt: NOW, shown: '1.1.0' }])
  expect([...h.store.keys()][0]).toMatch(/^updateNotice:[a-f0-9]{64}$/)
  expect(h.timers.every(timer => timer.cancelled)).toBe(true)
})

test('update notices throttle across sessions and announce each confirmed release once', async () => {
  const h = host()
  await checkUpdateNotice(h.$)
  await checkUpdateNotice(h.$)
  expect(h.urls).toHaveLength(1)
  h.state.now += UPDATE_NOTICE_INTERVAL_MS
  await checkUpdateNotice(h.$)
  expect(h.urls).toHaveLength(2)
  expect(h.logs).toHaveLength(1)
  const next = host({ store: h.store, remote: catalog('1.2.0') })
  next.state.now = h.state.now + UPDATE_NOTICE_INTERVAL_MS
  await checkUpdateNotice(next.$)
  expect(next.logs).toHaveLength(1)
  expect(next.logs[0]).toContain('1.2.0')
})

test('update notices keep user, project and local installation caches independent without storing paths', async () => {
  const store = new Map<string, unknown>()
  for (const scope of ['user', 'project', 'local']) {
    const h = host({ store, rows: [{ id: ID, scope, version: '1.0.0', installPath: ROOT, ...(scope === 'user' ? {} : { projectPath: PROJECT }) }] })
    await checkUpdateNotice(h.$)
    expect(h.logs).toHaveLength(1)
  }
  expect(store.size).toBe(3)
  expect(JSON.stringify([...store.entries()])).not.toContain(PROJECT)
})

test('update notices honor opt-out and host-disabled background updates before discovery', async () => {
  for (const env of [{ TRAJVIZ_OBS_UPDATE_NOTICES: '0' }, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, { DISABLE_UPDATES: '1' }, { DISABLE_AUTOUPDATER: '1' }]) {
    const h = host({ env })
    await checkUpdateNotice(h.$)
    expect(h.ran).toEqual([])
    expect(h.urls).toEqual([])
    expect(h.logs).toEqual([])
    expect(h.store.size).toBe(0)
  }
})

test('update notices skip pins, forks, local, managed, stale and unverified native installations', async () => {
  const cases: Settings[] = [
    { source: { source: 'github', repo: 'rshu/TrajViz-Obs', ref: 'main' } },
    { source: { source: 'github', repo: 'other/TrajViz-Obs' } },
    { source: { source: 'directory', path: '/local' } },
    { source: { source: 'git', url: 'https://github.com/rshu/TrajViz-Obs.git' } },
    { rows: [] }, { rows: [{ id: ID, scope: 'managed', version: '1.0.0', installPath: ROOT }] },
    { rows: [{ id: ID, scope: 'user', version: '1.0.0', installPath: ROOT, readFromFolder: ROOT }] },
    { root: '/local/source' }, { manifest: { name: 'trajviz-obs', version: '1.0.1' } },
    { extra: { 'trajviz-obs': { source: { source: 'github', repo: 'other/repo' } } } },
  ]
  for (const settings of cases) {
    const h = host(settings)
    await checkUpdateNotice(h.$)
    expect(h.urls).toEqual([])
    expect(h.logs).toEqual([])
    expect(h.store.size).toBe(0)
  }
})

test('update notices defer to effective native marketplace auto-update policy', async () => {
  for (const settings of [{ autoUpdate: true }, { extra: { 'trajviz-obs': { autoUpdate: true } } }, { autoUpdate: 'unknown' }]) {
    const h = host(settings)
    await checkUpdateNotice(h.$)
    expect(h.urls).toEqual([])
  }
  const override = host({ autoUpdate: true, extra: { 'trajviz-obs': { autoUpdate: false } } })
  await checkUpdateNotice(override.$)
  expect(override.logs).toHaveLength(1)
})

test('update notices never announce equal, older, prerelease, malformed or wrong-marketplace versions', async () => {
  for (const remote of [catalog('1.0.0'), catalog('0.9.9'), catalog('1.1.0-beta'), catalog('oops'), { name: 'other', plugins: catalog('1.1.0').plugins }, { name: 'trajviz-obs', plugins: [catalog('1.1.0').plugins[0], catalog('1.1.0').plugins[0]] }]) {
    const h = host({ remote })
    await checkUpdateNotice(h.$)
    expect(h.logs).toEqual([])
  }
})

test('update notices quietly retain retry throttle for offline failures without cached freshness claims', async () => {
  const h = host({ fail: 'offline' })
  await checkUpdateNotice(h.$)
  await checkUpdateNotice(h.$)
  expect(h.urls).toHaveLength(1)
  expect(h.logs).toEqual([])
  expect([...h.store.values()]).toEqual([{ checkedAt: NOW }])
  for (const fail of ['timer', 'inventory', 'settings', 'files', 'store', 'write']) {
    const broken = host({ fail })
    await checkUpdateNotice(broken.$)
    expect(broken.logs).toEqual([])
  }
})

test('update notices expire a slow check and never display its late response', async () => {
  let finish = (_: Response) => {}
  const h = host({ fetch: () => new Promise(resolve => { finish = resolve }) })
  const waiting = checkUpdateNotice(h.$)
  expect(checkUpdateNotice(h.$)).toBe(waiting)
  await until(() => h.urls.length === 1)
  h.timers.find(timer => timer.ms === 5000)!.callback()
  await waiting
  finish({ ok: true, text: JSON.stringify(catalog('1.2.0')) })
  for (let i = 0; i < 30; i++) await Promise.resolve()
  expect(h.logs).toEqual([])
  expect([...h.store.values()]).toEqual([{ checkedAt: NOW }])
})

test('update notices respect an opt-out changed while the catalog request is pending', async () => {
  let finish = (_: Response) => {}
  const h = host({ fetch: () => new Promise(resolve => { finish = resolve }) })
  const waiting = checkUpdateNotice(h.$)
  await until(() => h.urls.length === 1)
  h.state.env.TRAJVIZ_OBS_UPDATE_NOTICES = '0'
  finish({ ok: true, text: JSON.stringify(catalog('1.2.0')) })
  await waiting
  expect(h.logs).toEqual([])
})

test('update notices schedule once per day on real interactive Obs use, excluding updates, tools and headless', async () => {
  const h = host()
  const tracker: UpdateNoticeTrigger = {}
  await scheduleUpdateNotice(h.$, tracker, { interactive: false, personRequested: true, sub: 'help' })
  await scheduleUpdateNotice(h.$, tracker, { interactive: true, personRequested: false, sub: 'help' })
  await scheduleUpdateNotice(h.$, tracker, { interactive: true, personRequested: true, sub: 'update' })
  expect(h.timers).toEqual([])
  await scheduleUpdateNotice(h.$, tracker, { interactive: true, personRequested: true, sub: 'help' })
  await scheduleUpdateNotice(h.$, tracker, { interactive: true, personRequested: true, sub: 'overview' })
  expect(h.timers.map(timer => timer.ms)).toEqual([100])
  expect(h.ran).toEqual([])
  h.timers[0]!.callback()
  await until(() => h.logs.length === 1)
  await checkUpdateNotice(h.$)
  h.state.now += UPDATE_NOTICE_INTERVAL_MS
  await scheduleUpdateNotice(h.$, tracker, { interactive: true, personRequested: true, sub: 'overview' })
  expect(h.timers.filter(timer => timer.ms === 100)).toHaveLength(2)
})

test('native notice routing includes Desktop and VS Code without treating headless or plugin calls as interactive use', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on)
  let checks = 0
  on('env.get', (_, e) => {
    if (e.name === 'TRAJVIZ_OBS_UPDATE_NOTICES') checks++
    return { value: e.name === 'TRAJVIZ_OBS_TELEMETRY' || e.name === 'TRAJVIZ_OBS_UPDATE_NOTICES' ? '0' : undefined }
  })
  on('command.register', () => ({ value: { command: 'obs' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__trajviz-obs__obs' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'notice-routing' }))
  on('session.cwd', () => ({ value: PROJECT }))
  on('settings.read', () => ({ value: {} }))
  const help = async (origin: 'composer' | 'plugin' = 'composer') => {
    await $.command.run({ command: 'obs', args: 'help', origin: origin === 'composer' ? { kind: 'composer' } : { kind: 'plugin', name: 'fixture' }, presentation: { isFullscreen: false, columns: 80 } } as never)
    await clock.advance(100)
  }
  await $.session.start({ cwd: PROJECT, surface: null, isInteractive: false })
  await help()
  expect(checks).toBe(0)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: false })
  await help('plugin')
  expect(checks).toBe(0)
  await help()
  await until(() => checks === 1)
  await clock.advance(UPDATE_NOTICE_INTERVAL_MS)
  await $.session.start({ cwd: PROJECT, surface: 'vscode', isInteractive: false })
  await help()
  await until(() => checks === 2)
  await checkUpdateNotice($ as unknown as EngineInterface)
})
