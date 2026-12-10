import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import type { OpenCodeClient, PluginInfo } from '@opencode/client'
import { UpdateNotices, nativeAutoUpdates, packageNoticeEligible } from '../src/update-notice.js'
import type { UpdateNotice, UpdateNoticeState } from '../src/shared/update-notice.js'

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))
const flush = async () => { await tick(); await tick() }
type Response = { enabled: boolean; notice?: UpdateNotice; package?: { target: string } }
function harness(response: Response = { enabled: true, package: { target: 'trajviz-obs-opencode' } }) {
  const row: PluginInfo = { id: 'trajviz-obs', source: { type: 'package', target: 'trajviz-obs-opencode', version: '0.5.9', outdated: true }, features: { server: true }, state: { status: 'active' } }
  const read = mock(async (_input: object, _options?: { signal?: AbortSignal }) => response)
  const check = mock(async (_input: unknown, _options?: { signal?: AbortSignal }) => ({ data: [structuredClone(row)] }))
  const update = mock(async () => {})
  const server = { info: mock(async (_options?: unknown) => ({ hostname: 'test-server', paths: { tmp: '/private/tmp/test-server' }, urls: ['http://127.0.0.1:4096'], version: '2.2.5', pid: 123 })) }
  const client = { rpc: () => ({ updateNotice: read }), plugin: { check, update }, server } as unknown as OpenCodeClient
  const states: Record<string, UpdateNoticeState> = {}, show = mock((_text: string) => {})
  const storage = { read: (key: string) => states[key], write: (key: string, value: UpdateNoticeState) => { states[key] = value } }
  const notices = new UpdateNotices(show, storage)
  return { notices, client, row, read, check, update, show, storage, states, server }
}

afterEach(() => { mock.restore() })

describe('quiet update notices', () => {
  test('checks asynchronously once per connection without installing or exposing source details', async () => {
    const h = harness(), location = { directory: '/private/project' }
    h.notices.check(h.client, location, () => true)
    h.notices.check(h.client, location, () => true)
    expect(h.read).not.toHaveBeenCalled()
    await flush()
    expect(h.read).toHaveBeenCalledTimes(1)
    expect(h.check.mock.calls[0]?.[0]).toEqual({ location, target: 'trajviz-obs-opencode' })
    expect(h.update).not.toHaveBeenCalled()
    expect(h.show.mock.calls).toEqual([['TrajViz Obs update available. Run /obs update when ready.']])
    h.notices.close()
  })

  test('server opt-out and empty responses do not make package requests or display anything', async () => {
    for (const response of [{ enabled: false }, { enabled: true }]) {
      const h = harness(response)
      h.notices.check(h.client, undefined, () => true); await flush()
      expect(h.check).not.toHaveBeenCalled(); expect(h.show).not.toHaveBeenCalled()
      h.notices.close()
    }
  })

  test('local server results use the same toast without another native version request', async () => {
    const h = harness({ enabled: true, notice: { id: '0.5.10', installed: '0.5.9', available: '0.5.10' } })
    h.notices.check(h.client, undefined, () => true); await flush()
    expect(h.show.mock.calls[0]?.[0]).toContain('0.5.10 (installed 0.5.9)')
    expect(h.check).not.toHaveBeenCalled()
    h.notices.close()
  })

  test('native pins and tracking specifications are left to the native updater', async () => {
    for (const target of ['pkg@latest', '@scope/pkg@^1.2.3', 'pkg@1', 'pkg@1.2', 'pkg@1.x', 'pkg@1.2.x', 'pkg@1.2.3', 'github:owner/repo#main', 'github:owner/repo#custom-ref', 'github:owner/repo#semver:^1.0.0::path:plugin']) {
      expect(packageNoticeEligible(target)).toBe(false)
      const h = harness({ enabled: true, package: { target } })
      h.notices.check(h.client, undefined, () => true); await flush()
      expect(h.check).not.toHaveBeenCalled(); h.notices.close()
    }
    expect(nativeAutoUpdates('pkg@next')).toBe(false)
    expect(packageNoticeEligible('pkg')).toBe(true)
  })

  test('native durable state limits checks to daily and notices to a target and installed version', async () => {
    let now = Date.now()
    spyOn(Date, 'now').mockImplementation(() => now)
    const h = harness()
    h.notices.check(h.client, undefined, () => true); await flush(); h.notices.close()
    const reopened = new UpdateNotices(h.show, h.storage)
    reopened.check(h.client, undefined, () => true); await flush(); reopened.close()
    expect(h.check).toHaveBeenCalledTimes(1); expect(h.show).toHaveBeenCalledTimes(1)
    now += 86_400_001
    const tomorrow = new UpdateNotices(h.show, h.storage)
    tomorrow.check(h.client, undefined, () => true); await flush(); tomorrow.close()
    expect(h.check).toHaveBeenCalledTimes(2); expect(h.show).toHaveBeenCalledTimes(1)
    now += 86_400_001
    if (h.row.source.type === 'package') h.row.source.version = '0.5.10'
    const updated = new UpdateNotices(h.show, h.storage)
    updated.check(h.client, undefined, () => true); await flush(); updated.close()
    expect(h.show).toHaveBeenCalledTimes(2)
  })

  test('long-running clients recheck on later use while storage contains only hashed source identities', async () => {
    let now = Date.now()
    spyOn(Date, 'now').mockImplementation(() => now)
    const secret = 'git+https://user:SECRET@host.invalid/repository'
    const h = harness({ enabled: true, package: { target: secret } })
    if (h.row.source.type === 'package') h.row.source.target = secret
    h.notices.check(h.client, undefined, () => true); await flush()
    expect(JSON.stringify(h.states)).not.toContain('SECRET')
    expect(JSON.stringify(h.states)).not.toContain('host.invalid')
    now += 86_400_001
    h.notices.check(h.client, undefined, () => true); await flush()
    expect(h.read).toHaveBeenCalledTimes(2); expect(h.check).toHaveBeenCalledTimes(2)
    expect(h.show).toHaveBeenCalledTimes(1)
    h.notices.close()
  })

  test('changing, failed, current or updating packages cannot announce stale metadata', async () => {
    for (const kind of ['changed', 'failed', 'current', 'updating', 'ambiguous']) {
      const h = harness()
      if (kind === 'failed') h.row.state = { status: 'failed', error: 'Do not display private error' }
      if (h.row.source.type === 'package') {
        if (kind === 'changed') h.row.source.target = 'another-package'
        if (kind === 'current') delete h.row.source.outdated
        if (kind === 'updating') h.row.source.updating = true
      }
      if (kind === 'ambiguous') h.check.mockImplementation(async () => ({ data: [h.row, h.row] }))
      h.notices.check(h.client, undefined, () => true); await flush()
      expect(h.show).not.toHaveBeenCalled(); h.notices.close()
    }
  })

  test('disconnects and disposal suppress late results and disposal aborts its request', async () => {
    for (const close of [false, true]) {
      const h = harness(), pending = Promise.withResolvers<Response>()
      h.read.mockImplementation(async () => pending.promise)
      let live = true
      h.notices.check(h.client, undefined, () => live); await tick()
      if (close) h.notices.close(); else live = false
      pending.resolve({ enabled: true, notice: { id: '0.5.10', available: '0.5.10' } }); await flush()
      expect(h.show).not.toHaveBeenCalled(); expect(h.check).not.toHaveBeenCalled()
      if (close) expect(h.read.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      h.notices.close()
    }
  })

  test('offline and old-server failures are silent', async () => {
    const h = harness()
    h.read.mockRejectedValue(new Error('private URL and host error'))
    h.notices.check(h.client, undefined, () => true); await flush()
    expect(h.show).not.toHaveBeenCalled(); expect(h.check).not.toHaveBeenCalled()
    h.notices.close()
  })
})
