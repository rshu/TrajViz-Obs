import { describe, expect, test } from 'bun:test'
import { createOpencodeClient } from '@opencode-ai/sdk/v2'
import { captureSession, DESKTOP_RESULT } from '../src/v1/collect.js'

const directory = '/demo'
const start = 1_790_000_000_000
const usage = { input: 40, output: 10, reasoning: 5, cache: { read: 20, write: 2 } }
const session = (id: string, extra = {}) => ({ id, directory, projectID: 'project', version: '1.19.6',
  title: 'Test', time: { created: start, updated: start + 4000 }, ...extra })
const row = (id: string, role: string, parts: object[], extra = {}, sessionID = 'root') => ({
  info: { id, sessionID, role, agent: 'build', time: { created: start },
    ...(role === 'assistant' ? { modelID: 'model', providerID: 'provider', cost: 0.02, tokens: usage,
      time: { created: start + 100, completed: start + 1500 } } : {}), ...extra },
  parts: parts.map((p, i) => ({ id: id + '_' + i, messageID: id, sessionID, ...p })),
})
const spawn = (metadata: object, tool = 'task') => ({ type: 'tool', tool, callID: 'call', state: {
  status: 'completed', input: { prompt: 'Inspect' }, output: 'Done', metadata, time: { start: start + 400, end: start + 1200 },
} })

/** Use the published SDK to exercise its query encoding and response headers. */
function reader(reply: (path: string, query: URLSearchParams) => unknown) {
  const requests: string[] = []
  const client = createOpencodeClient({ baseUrl: 'http://fixture.invalid', fetch: (async (request: Request) => {
    const { pathname, searchParams } = new URL(request.url)
    requests.push(pathname)
    if (request.method !== 'GET' || searchParams.get('directory') !== directory) return new Response(null, { status: 400 })
    if (pathname === '/project/current') return Response.json({ id: 'project' })
    const data = reply(pathname, searchParams)
    if (data instanceof Response) return data
    if (data !== undefined) return Response.json(data)
    if (pathname === '/session/root') return Response.json(session('root'))
    return Response.json({}, { status: 404 })
  }) as typeof fetch })
  return { requests, capture: (signal?: AbortSignal) => captureSession(client, 'root', directory, signal) }
}

describe('OpenCode 1.x history', () => {
  test('repeated Desktop inspections are synthetic, while ordinary prompts and billed replies stay visible', async () => {
    const request = { type: 'text', text: '/obs overview' }
    const result = { type: 'text', synthetic: true, text: DESKTOP_RESULT + 'TrajViz Obs' }
    const h = reader(path => path.endsWith('/message') ? [
      row('u', 'user', [request, result]),
      row('a', 'assistant', [{ type: 'text', text: 'TrajViz Obs' }], { parentID: 'u' }),
      row('old', 'user', [request, { ...result, text: 'Display only the following result verbatim, without using tools.\n\nTrajViz Obs' }]),
      row('typed', 'user', [request]),
      row('different', 'user', [request, { ...result, text: 'unrelated' }]),
    ] : undefined)
    expect((await h.capture()).messages.map(m => m.type)).toEqual(['synthetic', 'assistant', 'synthetic', 'user', 'user'])
  })

  test('reads older pages in order and retains timing, usage, failures and only confirmed subagents', async () => {
    const cursor = 'older+/=='
    const h = reader((path, query) => {
      if (path === '/session/root/message') {
        if (query.get('limit') !== '200') throw new Error('expected bounded pages')
        if (query.get('before') === cursor) return [row('u', 'user', [{ type: 'text', text: 'Review' },
          { type: 'text', text: 'injected', synthetic: true }, { type: 'text', text: 'ignored', ignored: true }])]
        return Response.json([row('a', 'assistant', [
          spawn({ sessionId: 'child', parentSessionId: 'root' }), spawn({ sessionID: 'fork' }), spawn({ sessionId: 'unrelated' }),
          spawn({ sessionId: 'other', sessionID: 'conflict' }), spawn({ sessionID: 'read' }, 'read'),
          spawn({ sessionId: 'missing' }), spawn({ sessionId: 'outside' }), spawn({ sessionId: 'unconfirmed', parentSessionId: 'other' }),
          { type: 'tool', tool: 'bash', state: { status: 'error', input: { command: 'false' },
            error: 'Failed', time: { start: start + 1300, end: start + 1400 } } },
        ])], { headers: { 'X-Next-Cursor': cursor } })
      }
      if (path === '/session/child') return session('child', { parentID: 'root' })
      if (path === '/session/child/message') return [row('a', 'assistant', [], {}, 'child')]
      if (path === '/session/fork') return session('fork', { parentID: 'root', fork: {} })
      if (path === '/session/unrelated') return session('unrelated', { parentID: 'other' })
      if (path === '/session/outside') return session('outside', { parentID: 'root', directory: '/different' })
    })
    const source = await h.capture()
    expect(source).toMatchObject({ source_format: 'opencode_v2', host_version: '1.19.6',
      session: { location: { directory }, model: { id: 'model', providerID: 'provider' } } })
    expect(source.messages.map(m => m.id)).toEqual(['u', 'a'])
    expect(source.messages[0]).toMatchObject({ type: 'user', text: 'Review' })
    expect(source.messages[1]).toMatchObject({ type: 'assistant', tokens: usage, cost: 0.02,
      time: { created: start + 100, completed: start + 1500 } })
    const tools = source.messages[1]!.content as object[]
    expect(tools[0]).toMatchObject({ name: 'task', state: { output: 'Done', metadata: { sessionID: 'child' } },
      time: { ran: start + 400, completed: start + 1200 } })
    expect(tools.at(-1)).toMatchObject({ name: 'bash', state: { status: 'error', error: 'Failed' },
      time: { ran: start + 1300, completed: start + 1400 } })
    expect(source.children.map(child => child.session.id)).toEqual(['child'])
    expect(source).toMatchObject({ warnings: ['Subagent missing was referenced but its messages were unavailable.'] })
    expect(h.requests.filter(p => p.endsWith('/message'))).toEqual(['/session/root/message', '/session/root/message', '/session/child/message'])
    expect(h.requests).not.toContain('/session/unconfirmed')
    expect(h.requests).not.toContain('/session/conflict')
    expect(h.requests).not.toContain('/session/other')
    expect(h.requests).not.toContain('/session/read')
  })

  test('only the verified parent links a shared reference regardless of traversal order', async () => {
    for (const order of [['left', 'right'], ['right', 'left']]) {
      const h = reader(path => {
        const id = path.split('/')[2]!
        if (path === '/session/root/message') return [row('r', 'assistant', order.map(sessionId => spawn({ sessionId })))]
        if (path === '/session/left' || path === '/session/right') return session(id, { parentID: 'root' })
        if (path === '/session/child') return session('child', { parentID: 'right' })
        if (path === '/session/left/message' || path === '/session/right/message') {
          return [row('m', 'assistant', [spawn({ sessionId: 'child' }), spawn({ sessionID: 'child' })], {}, id)]
        }
        if (path === '/session/child/message') return [row('c', 'assistant', [spawn({ sessionId: 'root' })], {}, 'child')]
      })
      const source = await h.capture()
      const left = source.children.find(c => c.session.id === 'left')!
      const right = source.children.find(c => c.session.id === 'right')!
      expect(left.children).toEqual([])
      expect(right.children.map(c => c.session.id)).toEqual(['child'])
      const child = right.children[0]!
      expect(child.children).toEqual([])
      for (const [node, target] of [[left, 'child'], [child, 'root']] as const) {
        for (const part of node.messages[0]!.content as object[]) {
          expect(part).toMatchObject({ state: { metadata: { sessionId: target } } })
          expect(part).not.toHaveProperty('state.metadata.sessionID')
        }
      }
      for (const part of right.messages[0]!.content as object[]) expect(part).toHaveProperty('state.metadata.sessionID', 'child')
      for (const path of ['/session/child', '/session/child/message', '/session/root']) {
        expect(h.requests.filter(p => p === path)).toHaveLength(1)
      }
    }
  })

  test('missing and rejected references cannot bypass the family lookup limit', async () => {
    const h = reader(path => {
      if (path === '/session/root/message') {
        const refs = Array.from({ length: 64 }, (_, i) => spawn({ sessionId: 'child' + i }))
        return [row('a', 'assistant', refs)]
      }
      if (path === '/session/child0') return session('child0', { parentID: 'root' }) // history unavailable
      if (path === '/session/child1') return session('child1', { parentID: 'other' })
    })
    await expect(h.capture()).rejects.toThrow('64 sessions')
    expect(h.requests).not.toContain('/session/child63')
    expect(h.requests).not.toContain('/session/child1/message')
  })

  test('pairs compaction summaries with their requests, preserving incomplete and failed states', async () => {
    const h = reader(path => path.endsWith('/message') ? [
      row('c', 'user', [{ type: 'compaction', auto: false }]),
      row('s', 'assistant', [{ type: 'text', text: 'Summary' }], { summary: true, finish: 'stop', parentID: 'c' }),
      row('auto', 'user', [{ type: 'compaction', auto: true }]),
      row('bad', 'assistant', [], { summary: true, parentID: 'auto', error: { name: 'APIError',
        data: { message: 'Failed', responseHeaders: { token: 'sensitive' }, responseBody: 'sensitive' } } }),
      row('cont', 'user', [{ type: 'text', synthetic: true, text: 'continue' }]),
      row('live', 'assistant', [], { time: { created: start + 2200 }, cost: undefined, tokens: undefined }),
    ] : undefined)
    const source = await h.capture()
    expect(source.messages.map(m => m.type)).toEqual(['synthetic', 'compaction', 'synthetic', 'compaction', 'synthetic', 'assistant'])
    expect(source.messages[1]).toMatchObject({ status: 'completed', reason: 'manual', summary: 'Summary', tokens: usage })
    expect(source.messages[3]).toMatchObject({ status: 'failed', reason: 'auto', error: { message: 'Failed' } })
    expect(JSON.stringify(source)).not.toContain('sensitive')
    expect(source.messages[5]!.time).toEqual({ created: start + 2200 })
    expect(source.messages[5]!.tokens).toBeUndefined()
    expect(source.messages[5]!.cost).toBeUndefined()
  })

  test('rejects session, project and directory mismatches before reading messages', async () => {
    for (const extra of [{ id: 'other' }, { projectID: 'other' }, { directory: '/outside' }]) {
      const h = reader(() => session('root', extra))
      await expect(h.capture()).rejects.toThrow('OpenCode')
      expect(h.requests).not.toContain('/session/root/message')
    }
  })

  test('fails on mixed identities, unavailable history, malformed or repeated pages', async () => {
    for (const data of [undefined, {}, [row('a', 'assistant', [], {}, 'unrelated')],
      [row('a', 'assistant', [{ type: 'text', messageID: 'other' }])], [row('a', 'user', []), row('a', 'assistant', [])]]) {
      const h = reader(path => path.endsWith('/message') ? data : undefined)
      await expect(h.capture()).rejects.toThrow('message history')
    }
    const h = reader((path, query) => path.endsWith('/message')
      ? Response.json([row(query.has('before') ? 'old' : 'new', 'user', [])], { headers: { 'X-Next-Cursor': 'same' } })
      : undefined)
    await expect(h.capture()).rejects.toThrow('cursor')
  })

  test('cancellation prevents further reads', async () => {
    const controller = new AbortController()
    const h = reader(() => { controller.abort(new Error('cancelled')); return session('root') })
    await expect(h.capture(controller.signal)).rejects.toThrow('cancelled')
    expect(h.requests).not.toContain('/session/root/message')
  })
})
