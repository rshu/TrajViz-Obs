import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import path from 'node:path'
import plugin from '../src/server.js'
import { LocalCheckoutUpdater } from '../src/shared/local-update.js'
import * as telemetry from '../src/telemetry.js'
import type { UpdateNotice } from '../src/shared/update-notice.js'
import manifest from '../package.json'

test('server notices honor opt-out and share a validated read-only release lookup across locations', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'trajviz-notice-server-'))
  const sourcePath = await realpath(fileURLToPath(new URL('..', import.meta.url)))
  const previous = process.env.TRAJVIZ_OBS_UPDATE_NOTICES
  type Call = { signal: AbortSignal }
  type Handlers = { updateNotice(input: object, call: Call): Promise<{ enabled: boolean; notice?: UpdateNotice }>; localUpdateStatus(input: object, call: Call): Promise<{ version: string; loadedAt: number }> }
  const check = spyOn(LocalCheckoutUpdater.prototype, 'checkReleaseVersion').mockResolvedValue({ installed: '0.5.9', available: '0.5.10' })
  const plan = spyOn(LocalCheckoutUpdater.prototype, 'check').mockRejectedValue(new Error('A notice must never prepare an apply plan'))
  const apply = spyOn(LocalCheckoutUpdater.prototype, 'apply').mockRejectedValue(new Error('A notice must never apply an update'))
  const usage = spyOn(telemetry, 'createUsageReporter').mockReturnValue(Object.assign(() => {}, { enabled: () => false, flush: async () => {} }))
  const handlers: Handlers[] = [], cleanups: (() => void | Promise<void>)[] = []
  try {
    for (const project of ['project-a', 'project-b']) {
      const ctx = {
        options: { cacheRoot: path.join(directory, 'cache') }, location: { directory: path.join(directory, project) }, app: { version: '2.2.5' },
        plugin: { list: async () => ({ data: [{ id: 'trajviz-obs', source: { type: 'local', path: sourcePath }, state: { status: 'active' } }] }) },
        rpc: { register: async (_definition: unknown, methods: Handlers) => { handlers.push(methods); return { events: { emit: async () => {} }, dispose: async () => {} } } },
        tool: { transform: async () => ({ dispose: async () => {} }) },
        event: { subscribe: async function* ({ signal }: Call) { if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })) } },
      } as unknown as Parameters<typeof plugin.setup>[0]
      const close = await plugin.setup(ctx)
      if (close) cleanups.push(close)
    }
    const call = { signal: new AbortController().signal }
    const status = await handlers[0]!.localUpdateStatus({}, call)
    expect(status.version).toBe(manifest.version)
    expect(status.loadedAt).toBeLessThanOrEqual(Date.now())
    process.env.TRAJVIZ_OBS_UPDATE_NOTICES = '0'
    expect(await handlers[0]!.updateNotice({}, call)).toEqual({ enabled: false })
    expect(check).not.toHaveBeenCalled()
    process.env.TRAJVIZ_OBS_UPDATE_NOTICES = '1'
    const results = await Promise.all(handlers.map(methods => methods.updateNotice({}, call)))
    expect(check).toHaveBeenCalledTimes(1)
    expect(results.filter(result => result.notice)).toHaveLength(1)
    expect(results.find(result => result.notice)?.notice).toEqual({ id: '0.5.10', installed: '0.5.9', available: '0.5.10' })
    await handlers[0]!.updateNotice({}, call)
    expect(check).toHaveBeenCalledTimes(1)
    expect(plan).not.toHaveBeenCalled(); expect(apply).not.toHaveBeenCalled()
  } finally {
    if (previous === undefined) delete process.env.TRAJVIZ_OBS_UPDATE_NOTICES; else process.env.TRAJVIZ_OBS_UPDATE_NOTICES = previous
    await Promise.all(cleanups.map(close => close()))
    check.mockRestore(); plan.mockRestore(); apply.mockRestore(); usage.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})
