import { afterAll, beforeAll, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { renderToString } from 'solid-js/web'
import { createServer, type ViteDevServer } from 'vite'
import solid from 'vite-plugin-solid'

let server: ViteDevServer
let render: (args: string, text: string, data?: unknown) => string
beforeAll(async () => {
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'silent',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
    plugins: [solid({ ssr: true })],
  })
  const { DesktopResult } = await server.ssrLoadModule('/src/gui-result.tsx')
  render = (args, text, data) => renderToString(() => DesktopResult({ args, text, data })).replace(/ data-hk="[^"]*"|<!--.*?-->/g, '')
})
afterAll(async () => { await server?.close() })

test('a paged view keeps all five columns, complete literal values and its page controls', () => {
  const table = ['| step_id | role | command | tokens | elapsed |', '|---|---|---|---|---|',
    ...Array.from({ length: 25 }, (_, i) => `| ${i + 1} | assistant | cat **file** \\| head | 4,000 | 5s |`)].join('\n')
  const html = render('view workflow', `Workflow · 200 rows\n${table}\nrows 1–25 of 200\nFull view: /tmp/view.json`, {
    view: { id: 'workflow' }, inline: { table, data: 'hidden data' },
  })
  expect(html).toContain('Workflow · 200 rows')
  expect(html).toContain('role="region"')
  expect(html).toContain('tabindex="0"')
  expect(html).toContain('<th scope="col">step id</th>')
  expect(html.match(/<tr>/g)).toHaveLength(26)
  expect(html.match(/<td>/g)).toHaveLength(125)
  expect(html).toContain('cat **file** | head')
  expect(html).toContain('rows 1–25 of 200')
  expect(html).toContain('Full view: /tmp/view.json')
  expect(html).not.toContain('hidden data')
})

test('renders multiple comparisons without swallowing notes or malformed tables', () => {
  const table = '| | reference | compared |\n|---|---:|---:|\n| Steps | 13 | 23 |'
  const html = render('compare prev', `${table}\nNotes\n${table}\n\n| a | b |\n|---|---|\n| incomplete |`)
  expect(html.match(/<table>/g)).toHaveLength(2)
  expect(html).toContain('<th scope="col">Metric</th>')
  expect(html).toContain('Notes')
  expect(html).toContain('| incomplete |')
})

test('model prose uses semantic markup, code stays literal and links or HTML never execute', () => {
  const html = render('"analyze" why?', [
    'Analysis · Turn 4', '## **Cause**', 'Cache hit rate *fell*.', '- Use `Read`.', '- **Retry.**',
    '1. Inspect', '3. Test', '```text', '**literal**', '| A | B |', '|---|---|', '| 1 | 2 |', '```',
    '![image](https://example.org/pixel) [link](javascript:void(0)) <img src=x> <script>bad()</script>',
    '| Why | Action |', '|---|---|', '| **Cache** | `Read` |',
  ].join('\n'))
  expect(html).toContain('Analysis · Turn 4')
  expect(html).toContain('<h3><strong>Cause</strong></h3>')
  expect(html).toContain('<em>fell</em>')
  expect(html).toContain('<ul><li>Use <code>Read</code>.</li><li><strong>Retry.</strong></li></ul>')
  expect(html).toContain('<ol')
  expect(html).toContain('<li value="3">Test</li>')
  expect(html).toContain('**literal**')
  expect(html).toContain('| 1 | 2 |')
  expect(html.match(/<table>/g)).toHaveLength(1)
  expect(html).toContain('<td><strong>Cache</strong></td>')
  expect(html).not.toMatch(/<(?:a|img|script)\b/)
  expect(html).toContain('&lt;img')
})

test('pathological generated tables render as complete text without thousands of DOM cells', () => {
  const source = '| x | y |\n|---|---|\n' + '| 1 | 2 |\n'.repeat(4100) + 'Last line'
  const html = render('fixes', source)
  expect(html).not.toContain('<td>')
  expect(html).toContain(source)
})

test('diagnostics and raw evidence preserve aligned text, literal Markdown, and fix review tones', () => {
  const text = 'Files    size\n**literal**\n| A | B |\n|---|---|\n| 1 | 2 |'
  for (const args of ['help', 'step 23', 'collect opencode --inline', 'auto_fix --retry']) {
    const html = render(args, text)
    expect(html).toContain(text)
    expect(html).not.toContain('<table>')
    expect(html).not.toContain('<strong>')
  }
  const preview = '⚠ Check attachments.\n+ - Read <file> first.'
  expect(render('auto_fix', preview, { text: preview, dirty: true, instruction: 'Read <file> first.' })).toContain('obs-tone-success')
})

test('sessions picker validates IDs for native and capture lists and renders clickable buttons when enabled', async () => {
  const { sessionPickerItems } = await server.ssrLoadModule('/src/tui-model.ts')
  const { DesktopResult } = await server.ssrLoadModule('/src/gui-result.tsx')
  const native = sessionPickerItems([
    { id: 'ses_cur', title: 'Live work', tokens: 1200 },
    { id: 'ses_old', title: 'Earlier run', steps: 14 },
    { id: 'bad\0id', title: 'Rejected' },
  ], 'sessions', 'ses_cur')
  expect(native).toHaveLength(2)
  expect(native[0]).toMatchObject({ id: 'ses_cur', current: true, command: '' })
  expect(native[1]).toMatchObject({ id: 'ses_old', current: false, command: 'pane --session "ses_old"' })
  const capture = sessionPickerItems({ path: '/tmp/cap.jsonl', sessions: [{ session_id: 'cap_1', title: 'Captured' }] }, 'sessions --session /tmp/cap.jsonl')
  expect(capture).toHaveLength(1)
  expect(capture[0]!.command).toBe('pane --session "/tmp/cap.jsonl" --session-id "cap_1"')
  const html = renderToString(() => DesktopResult({
    args: 'sessions', text: 'OpenCode sessions', currentSessionID: 'ses_cur',
    data: [{ id: 'ses_cur', title: 'Live work' }, { id: 'ses_old', title: 'Earlier run' }],
    onOpenSession: () => {},
  }))
  expect(html).toContain('obs-session-pick')
  expect(html).toContain('Live work')
  expect(html).toContain('Earlier run')
  const zh = renderToString(() => DesktopResult({
    lang: 'zh-CN', args: 'sessions', text: 'OpenCode sessions', currentSessionID: 'ses_cur',
    data: [{ id: 'ses_cur', title: 'Live work' }], onOpenSession: () => {},
  }))
  expect(zh).toContain('选择要在实时面板中打开的会话')
  expect(zh).toContain('Live work')
  expect(zh).toContain(' · 当前')
})
