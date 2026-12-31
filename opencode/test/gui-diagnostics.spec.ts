import { afterAll, beforeAll, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { renderToString } from 'solid-js/web'
import { createServer, type ViteDevServer } from 'vite'
import solid from 'vite-plugin-solid'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'
import { PARTIAL_SNAPSHOT } from '../../hooks/testdata/quality.js'
import type { Snapshot } from '../src/types.js'

// Render the actual Solid components without starting a browser or an HTTP listener.
let server: ViteDevServer
let render: (snapshot: Snapshot | undefined, tab: number, canFix?: boolean, errorsOnly?: boolean, lang?: 'en' | 'zh-CN') => string
let review: (message: string, lang?: 'en' | 'zh-CN') => string
beforeAll(async () => {
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'silent',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
    plugins: [solid({ ssr: true })],
  })
  const { DesktopDiagnostics, FixReview } = await server.ssrLoadModule('/src/gui-diagnostics.tsx')
  review = (message, lang) => renderToString(() => FixReview({ message, lang, apply() {}, cancel() {} }))
  render = (snapshot, tab, canFix, errorsOnly, lang) => renderToString(() => DesktopDiagnostics({ lang, snapshot, tab, openIssues() {}, actions() {}, canFix, toggleErrors() {}, errorsOnly }))
})
afterAll(async () => { await server?.close() })

test('Desktop Patterns renders one ranked finding with safe text and clickable cited steps', () => {
  const snap = structuredClone(SNAPSHOT)
  snap.patterns.insights = [
    { title: 'Repeated edits', evidence: '3 edits of <file>.', action: 'Review the diff.', steps: [0, 12] },
  ]
  const html = render(snap, 3).replace(/<!--.*?-->/g, '')
  expect(html).toContain('1. Repeated edits')
  expect(html).toContain('3 edits of &lt;file')
  expect(html).toContain('→ Review the diff.')
  expect(html).not.toContain('Tool sequences')
  expect(html).toMatch(/<button[^>]*>Step 0<\/button>/)
  expect(html).toMatch(/<button[^>]*>Step 12<\/button>/)
})

test('Desktop review highlights the trigger, attachment warning and added line, with Cancel first', () => {
  const html = review('Step 9 · Bash\n⚠ Attachments cannot be replayed.\n+ - Read <file> first.')
  expect(html).toContain('Step 9 · Bash')
  expect(html).toContain('obs-tone-warning')
  expect(html).toContain('⚠ Attachments')
  expect(html).toContain('obs-tone-success obs-diff')
  expect(html).toContain('+ - Read &lt;file')
  expect(html).not.toContain('<file>')
  expect(html.indexOf('Cancel')).toBeGreaterThan(0)
  expect(html.indexOf('Cancel')).toBeLessThan(html.indexOf('Apply fix'))
  const zh = review('+ - Keep English evidence unchanged.', 'zh-CN')
  expect(zh).toContain('+ - Keep English evidence unchanged.')
  expect(zh).toContain('Enter/y 应用 · Esc/n 取消')
  expect(zh).toContain('取消')
  expect(zh.indexOf('取消')).toBeLessThan(zh.indexOf('应用修复'))
})

test('Desktop groups newest steps by turn and renders failures as distinct links', () => {
  const snap = structuredClone(SNAPSHOT)
  snap.timeline[0]!.turn = 6
  snap.timeline[0]!.errors = 1
  snap.timeline.at(-1)!.turn = 7
  const all = render(snap, 6)
  expect(all).toContain('Errors only (E)')
  expect(all).toContain('── Turn 7 ──')
  expect(all.indexOf('#311')).toBeLessThan(all.indexOf('#306'))
  const filtered = render(snap, 6, false, true)
  expect(filtered).toContain('obs-step obs-tone-danger')
  expect(filtered).toContain('#306')
  expect(filtered).not.toContain('#311')
  expect(filtered).not.toContain('Turn 7')
})

test('Desktop prioritizes the comparison and issues before charts, with notes last', () => {
  const snapshot = { ...SNAPSHOT, data_quality: PARTIAL_SNAPSHOT.data_quality,
    auto_fix_comparison: { summary: 'Auto-fix · improved · flagged steps 1 → 0', status: 'improved' as const } }
  const html = render(snapshot, 0)
  let cursor = -1
  for (const marker of ['Before and after', snapshot.auto_fix_comparison.summary, 'Top issue', 'View issues and evidence',
    '>Health<', 'class="obs-grid"', 'Token total incomplete', 'class="obs-charts"', '>Notes<']) {
    expect(html.indexOf(marker)).toBeGreaterThan(cursor)
    cursor = html.indexOf(marker)
  }
  expect(html).toContain('obs-verdict obs-tone-success')
  expect(html.match(/<svg\b/g)).toHaveLength(3)
  expect(html.split('Before and after')).toHaveLength(2)
  expect(html.split('Top issue')).toHaveLength(2)
  expect(render(snapshot, 2)).not.toContain('obs-verdict')
})

test('Desktop shows the comparison outcome in text and tone and limits quality warnings to missing evidence', () => {
  for (const [status, tone] of [['regressed', 'danger'], ['inconclusive', 'warning'], ['pending', 'info'], ['unchanged', 'neutral']] as const) {
    const html = render({ ...SNAPSHOT, auto_fix_comparison: { status, summary: 'Retry ' + status } }, 0)
    expect(html).toContain('obs-verdict obs-tone-' + tone)
    expect(html).toContain('Retry ' + status)
  }
  const quality = { source: 'native', basis: 'records', fields: {} }
  for (const capture_complete of [true, null, false]) {
    const html = render({ ...SNAPSHOT, data_quality: { ...quality, capture_complete } }, 0)
    expect(html).not.toContain('obs-verdict')
    expect(html.includes('! Partial data')).toBe(capture_complete === false)
  }
  expect(render(undefined, 0)).toContain('Loading session data')
})

test('Desktop keeps eight metrics and distinguishes missing, free and estimated cost', () => {
  for (const [cost, amount, source] of [
    [undefined, '—', 'Not reported'],
    [{ usd: 0, source: 'provider' }, '$0.00', 'reported by OpenCode'],
    [{ usd: 1.42, source: 'estimate' }, '~$1.42', 'estimated'],
  ] as const) {
    const html = render({ ...SNAPSHOT, engine_usage: { cost } }, 0).replace(/<!--.*?-->/g, '')
    const grid = html.match(/<dl\b[^>]*aria-label="Session metrics"[^>]*>[\s\S]*?<\/dl>/)?.[0] ?? ''
    expect(grid.match(/class="obs-card"/g)).toHaveLength(8)
    expect(grid.match(/>Cache read</g)).toHaveLength(1)
    const price = grid.split('>Cost</dt>')[1]
    expect(price).toContain('>' + amount + '</dd>')
    expect(price).toContain('>' + source + '</dd>')
  }
})

test('Desktop assigns the failure indicator to the failed calls, not all tools', () => {
  const tools = (snap: Snapshot) => render(snap, 0).replace(/<!--.*?-->/g, '')
    .split('>Tools</dt>')[1]?.split('</div>')[0]
  expect(tools(SNAPSHOT)).toContain('>196</dd>')
  expect(tools(SNAPSHOT)).toContain('× 7 failed · 96.4% success')
  expect(tools({ ...SNAPSHOT, tools: { ...SNAPSHOT.tools, unknown: 1, success_rate: null } }))
    .toContain('× 7 observed failures · 1 unknown outcome')
})

test('Desktop health disclosure summarizes verdicts and exposes evidence without hover', () => {
  const health = (snap: Snapshot) => render(snap, 0).replace(/<!--.*?-->/g, '')
    .match(/<details\b[^>]*class="obs-health"[^>]*>[\s\S]*?<\/details>/)?.[0] ?? ''
  const checks = health(SNAPSHOT)
  const summary = checks.match(/<summary>(.*?)<\/summary>/)?.[1]
  expect(summary).toContain('2 warnings')
  expect(summary).toContain('2 good')
  expect(summary).not.toContain('%')
  expect(checks).not.toContain('title=')
  expect(checks).toContain('Tool success 96.4% · ✓ Good')
  expect(checks).toContain('7 of 196 tool calls failed')
  expect(checks).toContain('Context 71.2%')
  const partial = { ...SNAPSHOT, tools: { ...SNAPSHOT.tools, unknown: 1 } }
  expect(health(partial)).toContain('Tool success · — Unavailable')
  expect(render(partial, 0)).not.toContain('96.4% success')
  expect(health({ ...SNAPSHOT, health: [] })).toBe('')
  const unknown = health(PARTIAL_SNAPSHOT)
  expect(unknown).toContain('2 unrated')
  expect(unknown).toContain('Tool success · — Unavailable')
  expect(unknown).not.toMatch(/N\/A|good/i)
  expect(render(PARTIAL_SNAPSHOT, 0)).toMatch(/<button\b[^>]*obs-quality[^>]*>.*View details<\/button>/)

  const cache = { metric: 'Cache efficiency', status: 'good', label: '99.5%', detail: 'Cached input' }
  for (const [snap, value] of [[SNAPSHOT, '✓ 99.5%'], [PARTIAL_SNAPSHOT, '—']] as const) {
    const grid = render({ ...snap, health: [cache] }, 0).split('>Cache efficiency</dt>')[1]
    expect(grid?.replace(/<!--.*?-->/g, '')).toContain('>' + value + '</dd>')
  }
})

test('Desktop Tools, Agents and Context each draw one chart and retain complementary details', () => {
  const snapshot = structuredClone(SNAPSHOT)
  snapshot.context.window_note = 'Window is approximate.'
  const tools = render(snapshot, 1), agents = render(snapshot, 4), context = render(snapshot, 5)
  for (const html of [tools, agents, context]) {
    expect(html.match(/<svg\b/g)).toHaveLength(1)
    expect(html).not.toMatch(/[━▁▂▃▄▅▆▇█]/)
  }
  for (const label of ['Tool calls', 'Tool outcomes', 'Files', 'Skills']) expect(tools).toContain(label)
  expect(agents.split('/obs view agent_swimlane')).toHaveLength(2)
  expect(agents).toContain('obs-agent-name')
  expect(context).not.toContain('Window source:')
  expect(context.split(snapshot.context.window_note)).toHaveLength(2)
  expect(context).toContain('class="obs-chart-caption"><summary>Window')
  expect(context).toContain('largest drop')
  expect(context).toContain('Token use')
})

test('Desktop charts offer one keyboard stop each, a value and full ranking or activity actions', () => {
  const overview = render(SNAPSHOT, 0)
  expect(overview.match(/role="slider"/g)).toHaveLength(3)
  expect(overview.match(/tabindex="0"/gi)).toHaveLength(3)
  expect(overview.match(/aria-valuetext=/g)).toHaveLength(3)
  expect(overview).toContain('fill="var(--obs-output)"')
  expect(overview).toContain('fill="var(--obs-context)"')
  expect(overview).not.toContain('<title>')
  const tools = render(SNAPSHOT, 1), agents = render(SNAPSHOT, 4)
  expect(tools).toMatch(/<button[^>]+aria-label="Full ranking · \/obs view tool_usage"/)
  expect(agents).toMatch(/<button[^>]+aria-label="Full activity · \/obs view agent_swimlane"/)
  const bars = [...agents.matchAll(/<rect[^>]* fill="([^"]+)"/g)].map(m => m[1])
  expect(new Set(bars).size).toBe(2)
})

test('Desktop tool bars partition known and unknown outcomes, preserving long labels', () => {
  const snapshot = structuredClone(SNAPSHOT)
  const tool = 'fetch_repository_metadata'
  snapshot.tools.by_tool = [{ tool, calls: 8, errors: 2, unknown: 1 }]
  const html = render(snapshot, 1)
  expect(html).toContain('>' + tool + '</text>')
  expect(html).toContain('Unknown outcomes · 1')
  const bars = [...html.matchAll(/<rect[^>]* width="([^"]+)"[^>]* fill="var\(--obs-(\w+)\)"/g)]
  expect(bars.map(m => m[2])).toEqual(['success', 'danger', 'neutral'])
  const sum = bars.reduce((total, bar) => total + Number(bar[1]), 0)
  expect(bars.map(m => Number(m[1]) / sum)).toEqual([5 / 8, 2 / 8, 1 / 8])
  snapshot.tools.by_tool = [{ tool: '<tag>'.repeat(15), calls: 7, errors: null }]
  const missing = render(snapshot, 1)
  expect(missing).toContain('aria-valuetext="' + '<tag>'.repeat(15))
  expect(missing).toMatch(/<text [^>]+>&lt;tag.*?…<\/text>/)
  expect(missing).toContain('fill="var(--obs-neutral)"')
  expect(missing).not.toContain('fill="var(--obs-success)"')
  snapshot.tools.by_tool = []
  expect(render(snapshot, 1)).not.toContain('role="slider"')
})

test('Desktop collapses chart help and only explains markers that occur in the session', () => {
  const snapshot = structuredClone(SNAPSHOT)
  snapshot.swimlane.total_steps = 3
  snapshot.swimlane.lanes = []
  snapshot.series.durations = { steps: [0, 1, 2], seconds: [null, 0, 3], outliers: [] }
  snapshot.series.tokens = { steps: [0, 1], fresh: [0, 1], cache_read: [0, 2], cache_write: [0, 3], output: [0, 4] }
  snapshot.series.context = { turns: [1, 2], occupancy: [200, 250], compactions: [] }
  snapshot.swimlane.lanes.push({ id: '__user__', label: 'User', segments: [{ start: 0, end: 0 }] })
  const html = render(snapshot, 0).replace(/<!--.*?-->/g, '')
  expect(html.match(/<details[^>]* class="obs-chart-caption">/g)).toHaveLength(3)
  expect(html).not.toMatch(/× Unknown|△ Outlier|Compaction<|Step 0 · unknown|Step 0\nFresh/)
  expect(html).toContain('Step 1 · 0 seconds')
  const agents = render(snapshot, 4)
  expect(agents).not.toContain('>User<')
  snapshot.series.durations.seconds[1] = null
  snapshot.series.durations.outliers = [2]
  snapshot.series.context.compactions = [1]
  const flagged = render(snapshot, 0).replace(/<!--.*?-->/g, '')
  for (const label of ['× Unknown', '△ Outlier in range', 'Compaction at step 1']) expect(flagged).toContain(label)
})

test('context connects measurements across prompts, with a break only at unknown occupancy', () => {
  const snapshot = structuredClone(SNAPSHOT)
  snapshot.swimlane = { total_steps: 8, lanes: [{ id: '__user__', label: 'User', segments: [
    { start: 2, end: 2 }, { start: 6, end: 6 },
  ] }] }
  snapshot.series = {
    tokens: { steps: [], fresh: [], cache_read: [], cache_write: [], output: [] },
    durations: { steps: [], seconds: [], outliers: [] },
    context: { turns: [1, 3, 4, 5, 6, 7], occupancy: [10, 20, null, 30, null, 40], compactions: [] },
  }
  const html = render(snapshot, 5)
  const path = html.match(/<path\b[^>]* d="([^"]+)" fill="none" stroke="var\(--obs-context\)"/)?.[1]
  expect(path?.match(/[ML]/g)).toEqual(['M', 'L', 'M', 'L'])
  expect(html.match(/<circle\b/g)).toHaveLength(4)
})

test('context range whiskers and dots share the selected step on a compressed axis', () => {
  const snapshot = structuredClone(SNAPSHOT)
  snapshot.swimlane = { total_steps: 128, lanes: [] }
  snapshot.series = {
    tokens: { steps: [], fresh: [], cache_read: [], cache_write: [], output: [] },
    durations: { steps: [], seconds: [], outliers: [] },
    context: { turns: [0, 1, 2, 3], occupancy: [20, 70, 35, 10], compactions: [] },
  }
  const html = render(snapshot, 5)
  const dots = [...html.matchAll(/<circle\b[^>]* cx="([^"]+)"/g)].map(m => m[1])
  const whiskers = [...html.matchAll(/<line\b[^>]* x1="([^"]+)" x2="([^"]+)"[^>]*stroke="var\(--obs-context\)"/g)]
  expect(dots).toHaveLength(2)
  expect(whiskers.map(m => m[1])).toEqual(dots)
  expect(whiskers.map(m => m[2])).toEqual(dots)
})

test('Desktop issue actions distinguish a fixable current session from a saved capture', () => {
  const snapshot = structuredClone(SNAPSHOT)
  snapshot.issues[0] = { ...snapshot.issues[0]!, issue_id: 17, auto_fix_id: 17, steps: [0, 6], suggestion: 'Run a focused test.' }
  snapshot.issues[1] = { ...snapshot.issues[1]!, issue_id: 19, auto_fix_id: 18 }
  const visible = (tab: number, canFix: boolean) => render(snapshot, tab, canFix).replace(/<!--.*?-->/g, '')
  const overview = visible(0, true), issues = visible(2, true)
  expect(overview).toContain('Run a focused test.')
  expect(overview).toContain('Inspect step 0')
  expect(overview).toContain('Ask AI')
  expect(overview).toContain('Preview fix')
  for (const key of ['e', 'i', 'a']) {
    expect(overview).toContain('aria-keyshortcuts="' + key + '"')
    expect(issues).toContain('aria-keyshortcuts="' + key + '"')
  }
  expect(visible(0, false)).not.toContain('aria-keyshortcuts="a"')
  expect(issues).not.toMatch(/aria-keyshortcuts="e"[^>]+aria-label="Inspect step 6"/)
  expect(overview).toContain('#17 [auto-fix]')
  expect(issues).toContain('#17 [auto-fix]')
  expect(issues).toContain('#19 ')
  expect(issues).not.toContain('#19 [auto-fix]')
  expect(issues).toContain('Inspect step 6')
  expect(issues).toContain('claude plugin validate failed 4 times')
  expect(issues.match(/Preview fix/g)).toHaveLength(1)
  expect(issues.match(/class="obs-button obs-step obs-tone-info"/g)).toHaveLength(snapshot.bottlenecks.length)
  expect(visible(2, false)).not.toContain('Preview fix')
  expect(visible(6, false)).toContain('Browse full timeline')
  expect(render(snapshot, 6).match(/class="obs-button obs-step obs-tone-info"/g)).toHaveLength(snapshot.timeline.length)
})

test('Electron translates UI labels and supplied issue advice without rewriting evidence', () => {
  const snap = structuredClone(SNAPSHOT)
  Object.assign(snap.issues[0]!, {
    category: 'bash_read', title_zh: '使用命令行读取文件', suggestion_zh: '优先使用读取工具。',
    evidence: 'Health · Steps · Turn 17',
  })
  const overview = render(snap, 0, true, false, 'zh-CN')
  expect(overview).toContain('健康状况')
  expect(overview).toContain('使用命令行读取文件')
  expect(overview).toContain('优先使用读取工具。')
  expect(render(snap, 2, true, false, 'zh-CN')).toContain('Health · Steps · Turn 17')
  expect(render(snap, 0, true, false, 'en')).not.toContain('优先使用读取工具。')
})

test('Electron shows the same unresolved finding on Overview and Issues, preserving issue IDs on saved sessions', () => {
  const snap = structuredClone(SNAPSHOT)
  Object.assign(snap.issues[0]!, { category: 'recovered_error', kind: 'error', issue_id: 2 })
  Object.assign(snap.issues[1]!, {
    category: 'bash_read', kind: 'antipattern', title: 'Shell read',
    title_zh: '命令行读取', steps: [0, 0, 4], issue_id: 21, auto_fix_id: 21,
  })
  const overview = render(snap, 0, true).replace(/<!--.*?-->/g, '')
  expect(overview).toContain('! #21 [auto-fix] Shell read')
  expect(overview).not.toContain('#2 ')
  expect(overview).toMatch(/<button [^>]*obs-open-step[^>]*>Step 0<\/button>/)
  expect(overview.indexOf('>Activity<')).toBeGreaterThan(overview.indexOf('>Session<'))
  const issues = render(snap, 2, false, false, 'zh-CN').replace(/<!--.*?-->/g, '')
  expect(issues).toContain('✓ 已恢复 #2')
  expect(issues).toMatch(/<details [^>]*data-obs-issue="1"[^>]*open[^>]*><summary[^>]*>! #21 命令行读取/)
  expect(issues.match(/>步骤 0<\/button>/g)).toHaveLength(1)
  expect(issues).not.toMatch(/\[auto-fix\]|预览修复<\/button>/)
})

test('Electron Chinese charts localize legends, hover content and screen reader hints', () => {
  const html = render(SNAPSHOT, 0, true, false, 'zh-CN').replace(/<!--.*?-->/g, '')
  for (const label of ['Fresh input', 'Cache written', 'Work step', 'Hover to inspect', 'Step 0', 'Step 1', ' seconds']) {
    expect(html).not.toContain(label)
  }
  for (const label of ['新增输入', '缓存写入', '步骤耗时', '聚焦图表后用方向键查看', '窗口占比']) {
    expect(html).toContain(label)
  }
  const tools = render(SNAPSHOT, 1, true, false, 'zh-CN')
  expect(tools).toContain('完整排名 · /obs view tool_usage')
  expect(tools).not.toContain('Failures · ')
})
