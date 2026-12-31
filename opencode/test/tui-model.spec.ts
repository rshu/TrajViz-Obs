import { describe, expect, test } from 'bun:test'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'
import { PARTIAL_SNAPSHOT, UNKNOWN_SNAPSHOT, ZERO_SNAPSHOT } from '../../hooks/testdata/quality.js'
import { TABS, terminalTabs, commandDisplay, commandText, resultText, compact, duration, errorMessage, issueActions, latestPhaseLabel, metrics, percent, tokenBreakdown, resultNavigation, resultPage, safeText, sections, statusLine, trend, withTarget } from '../src/tui-model.js'
import { ViewPages } from '../src/tui-pages.js'
import { analyzeSelection, parseArgs } from '../src/shared/args.js'
import { canReopen, copyInTerminal, modelCopyAction } from '../src/tui-model.js'

test('copied responses keep model formatting without UI headers, terminal sequences or private approval fields', () => {
  const reply = '| file | line |\n|---|---|\n| demo | 1 |\n\t\x1b[31mraw\x1b[0m'
  expect(modelCopyAction({ args: 'analyze --new why', data: { reply } })?.value).toBe(reply.replaceAll(/\x1b\[\d+m/g, ''))
  const path = '/server/会话 with spaces/labels.json', command = '/obs labels ' + JSON.stringify(path)
  const labels = { path, text: 'Phase summary · ' + command, labels_command: command }
  expect(modelCopyAction({ args: 'label', data: labels })).toEqual({ label: 'Labels command', value: command })
  for (const altered of [{ path: '/other' }, { text: 'hidden' }, { error: 'provider error' }]) {
    expect(modelCopyAction({ args: 'label', data: { ...labels, ...altered } })).toBeUndefined()
  }
  for (const args of ['fixes', 'label']) {
    expect(modelCopyAction({ args, data: { text: 'body', path: 'hidden' } })?.value).toBe('body')
    expect(modelCopyAction({ args, pending: true, data: { text: 'pending' } })).toBeUndefined()
  }
  for (const args of ['auto_fix', 'auto_fix --retry', 'auto_fix cleanup', 'auto_fix --issue 3']) {
    expect(canReopen(args, {token:'secret'})).toBe(false)
    expect(modelCopyAction({ args, data: {reply, text:reply} })).toBeUndefined()
  }
  expect(copyInTerminal({copyToClipboardOSC52: () => false}, reply)).toContain('unavailable')
  expect(copyInTerminal({copyToClipboardOSC52: () => { throw Error('hidden') }}, reply)).not.toContain('hidden')
})

describe('result pages', () => {
  test('cached series keep the step span and count grouped lines instead of points', () => {
    const pages = new ViewPages()
    const series = 'first ▁\nsecond █\nthird ▅\n241 points · steps 1–241 · lines 4–6 of 8'
    const data = { rows_total: 241, inline: { series }, page: { offset: 3, count: 3, total: 8, unit: 'lines' } }
    expect(pages.add({ data, text: 'Chart\n' + series + '\nFull view: file.json' })).toBe(true)
    const args = 'view token_usage --session "file name" --offset 4 --limit 2'
    const page = pages.read(args)!
    expect(page.text).toBe('Chart\nsecond █\nthird ▅\n241 points · steps 1–241 · lines 5–6 of 8\nFull view: file.json')
    expect(resultPage(args, page.data)?.next).toBe('view token_usage --session "file name" --limit 2 --offset 6')
    expect(pages.read('view token_usage --offset 6')).toBeUndefined()
    expect(pages.add({ data: { rows_total: 2, inline: { data: [1, 2] } }, text: 'JSON' })).toBe(false)
  })

  test('patterns caches complete paragraphs with their evidence, action and original rank', () => {
    const pages = new ViewPages()
    const second = '2. Long wait · Step 5\n   60s above median.\n   Next · Inspect timing.'
    const series = '1. Repeated failures · Steps 0, 2\n   Two failures.\n   Next · Check input.\n\n' + second
    const data = { view: { id: 'hotspots' }, rows_total: 2, inline: { series }, page: { unit: 'rows', offset: 0, count: 2, total: 2 } }
    const text = 'Patterns\n' + series + '\n\nRaw hotspots · rerun with --json'
    expect(pages.add({ data, text })).toBe(true)
    expect(pages.read('patterns')!.text).toBe(text)
    const args = 'patterns --limit 1 --offset 1'
    const page = pages.read(args)!
    expect(page.text).toBe('Patterns\n' + second + '\n\nFindings 2–2 of 2\n\nRaw hotspots · rerun with --json')
    expect(resultPage(args, page.data)?.label).toBe('Findings 2–2 of 2')
  })

  test('displayed pages stop at the last complete row when formatting expands a wide table', () => {
    const heading = 'field'.repeat(24)
    const rows = Array.from({ length: 400 }, (_, index) => `| ${index} | ${'v'.repeat(75)} |`)
    const table = [`| step | ${heading} |`, '|---|---|', ...rows, '', 'rows 1–400 of 400'].join('\n')
    const result = { text: table, data: { rows_total: 400, inline: { table }, page: { offset: 0, count: 400, total: 400, unit: 'rows' } } }
    const pages = new ViewPages()
    expect(pages.add(result)).toBe(true)
    expect(commandDisplay(result, 'desktop')).toEqual(result)
    const shown = pages.read('view steps --limit 400')!
    expect(shown.text).toBe(commandDisplay(result).text)
    const count = shown.text.match(/^step: /gm)!.length
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThan(400)
    expect(shown.text.length).toBeLessThanOrEqual(64_000)
    expect(shown.text).toEndWith(`rows 1–${count} of 400`)
    expect(resultPage('view steps --limit 400', shown.data)?.next).toBe(`view steps --limit 400 --offset ${count}`)
    expect(result.data.page.count).toBe(400)
    const next = pages.read('view steps --limit 400 --offset ' + count)!
    expect(next.text).toContain('step: ' + count + '\n')
  })

  test('back follows visited offsets across pages clipped to different sizes', () => {
    const data = (offset: number, count: number) => ({ rows_total: 100, page: { unit: 'rows', offset, count, total: 100 } })
    const first = 'issues --limit 25 --session "demo run.jsonl"'
    const second = resultNavigation(first, data(0, 8))!.next!
    const third = resultNavigation(second.args, data(8, 12), second.back)!.next!
    const back = resultNavigation(third.args, data(20, 25), third.back)!.previous!
    expect(back.args).toBe(second.args)
    expect(resultNavigation(back.args, data(8, 12), back.back)!.previous!.args).toBe(first)
  })

  test('keeps quoted selectors and filters while stepping by the number of rows actually returned', () => {
    const args = 'view workflow "agent=Foo Bar" --session "demo run.jsonl" --session-id="a b" --limit 5 --offset=0 -offset 8'
    const result = resultPage(args, { rows_total: 18, page: { unit: 'rows', count: 3, offset: 8, total: 18 } })
    expect(result?.label).toBe('Rows 9–11 of 18')
    for (const [command, offset] of [[result?.previous, '3'], [result?.next, '11']] as const) {
      expect(command?.match(/-offset/g)).toHaveLength(1)
      expect(parseArgs(command!)).toEqual({ ...parseArgs(args), flags: { ...parseArgs(args).flags, offset } })
    }
  })

  test('paginates grouped chart lines, preserves old table responses and never pages entire JSON exports', () => {
    expect(resultPage('view token_usage --limit 2', { rows_total: 202, page: { unit: 'lines', count: 2, offset: 0, total: 3 } }))
      .toEqual({ label: 'Lines 1–2 of 3', next: 'view token_usage --limit 2 --offset 2' })
    expect(resultPage('issues --offset=25', { rows_total: 27 }))
      .toEqual({ label: 'Rows 26–27 of 27', previous: 'issues --offset 0' })
    expect(resultPage('issues --json', { rows_total: 27, inline: { data: [] } })).toBeUndefined()
    expect(resultPage('issues', { rows_total: 0 })).toEqual({ label: 'No rows' })
    expect(resultPage('timeline --offset 100', { rows_total: 12 })?.previous).toBe('timeline --offset 0')
    expect(resultPage('timeline', { rows_total: 12, page: { unit: 'rows', offset: 0, total: 12, count: 0 } })?.next).toBeUndefined()
    expect(resultPage('update', { rows_total: 123 })).toBeUndefined()
  })
})

describe('native pane data', () => {
  test('issue actions respect cited step zero, exact fix IDs and the selected capture', () => {
    const issue = { ...SNAPSHOT.issues[0]!, title: 'Failed --session other --new', steps: [0, 13], auto_fix_id: 7 }
    const actions = issueActions(issue, 2, 0, true)
    expect(actions.evidence).toBe('step 0')
    expect(actions.preview).toBe('auto_fix --issue 7')
    expect(issueActions(issue, 2, 3, false).evidence).toBeUndefined()
    expect(issueActions(issue, 2, 0, false).preview).toBeUndefined()
    expect(issueActions({ ...issue, auto_fix_id: null }, 2, 0, true).preview).toBeUndefined()
    const target = ' --session "/fixture file.json" --session-id "A"'
    const question = analyzeSelection(withTarget(actions.analyze, target))
    expect(question).toMatchObject({ once: true, session: '/fixture file.json', captureSessionId: 'A' })
    expect(question.fresh).toBeUndefined()
    expect(question.question).toContain('issue #7 at step 0')
    expect(question.question).toContain(issue.title)
    expect(withTarget(actions.evidence!, target)).toBe('step 0' + target)
    const mismatch = issueActions({ ...issue, issue_id: 8 }, 2, 0, true)
    expect(mismatch.preview).toBeUndefined()
    expect(mismatch.analyze).toContain('issue #8 at step 0')
    const unmapped = issueActions({ ...issue, issue_id: null }, 2, 0, true)
    expect(unmapped.preview).toBeUndefined()
    expect(unmapped.analyze).toContain('this issue at step 0')
  })

  test('context plots use the model window and show missing window sizes', () => {
    expect(trend([120, 1000, 1100], 3, 1000)).toBe('▁██')
    expect(trend([120], 3, 1000)).toBe('▁')
    expect(trend([120], 3, null)).toBe('Window unknown')
  })

  test('timeline links come from step metadata, never the preview', () => {
    const row = SNAPSHOT.timeline[0]!
    const timeline = [{ ...row, step: 0, preview: '#139 misleading preview' }, { ...row, step: 5, preview: '' }]
    const section = sections({ ...SNAPSHOT, timeline }, 6, 60)[0]!
    expect(section.stepAt).toEqual({ 0: 5, 1: 0 })
    expect(section.lines[2]?.trim()).toBe('#139 misleading preview')
  })

  test('the terminal and desktop overview lead with the retry verdict only for auto-fix forks', () => {
    const summary = 'Auto-fix · improved · Oversized tool output\nFlagged steps 1 → 0 · Tools 2 → 1 · Errors 0 → 0\nOutput 200 → 10 · Tokens 500 → 80 · Time 3s → 1s\n/obs auto_fix --finish'
    const snap = { ...SNAPSHOT, auto_fix_comparison: { summary } }
    expect(sections(snap, 0, 60)[0]).toEqual({ title: 'Before and after', lines: summary.split('\n') })
    expect(sections(snap, 2, 60)).toEqual(sections(SNAPSHOT, 2, 60))
  })

  test('Timeline separates real turns and isolates failed steps without treating unknown outcomes as errors', () => {
    const row = SNAPSHOT.timeline[0]!
    const snap = { ...SNAPSHOT, timeline: [
      { ...row, step: 203, role: 'user', category: 'user', turn: 7, tokens: 0, duration_s: 0 },
      { ...row, step: 204, turn: 7, category: 'tool_calls', duration_s: 0.015, tool_calls: 1, errors: null, unknown_outcomes: 1 },
      { ...row, step: 205, turn: 7, category: 'system_error', tool_calls: 0, errors: 0 },
    ], timeline_history: { steps: [{ ...row, step: 14, errors: 1, turn: 1 }], omitted_errors: 3 } }
    const all = sections(snap, 6, 56)[0]!
    expect(all.lines).toContain('#203 user')
    expect(all.lines.join(' ')).toContain('<0.1s')
    expect(all.lines.filter(item => item.includes('Turn 7'))).toHaveLength(1)
    expect(Object.values(all.stepAt!)).toEqual([205, 204, 203, 14])
    for (const layout of ['text', 'terminal', 'desktop'] as const) {
      const filtered = sections(snap, 6, 56, layout, true)[0]!
      expect(Object.values(filtered.stepAt!)).toEqual([205, 14])
      expect(Object.values(filtered.stepTone!)).toEqual(['danger', 'danger'])
      expect(filtered.lines.join(' ')).toContain('system error')
      expect(filtered.lines.join(' ')).not.toContain('system error · error')
      expect(filtered.lines).toContain('── Turn 1 ──')
      expect(filtered.lines.join(' ')).toContain('3 more earlier error steps')
    }
  })

  test('native SDK error objects show only their sanitized message', () => {
    const error = { type: 'rpc.internal', message: '\u001b[31mRPC call failed\u001b[0m\u0007', data: { secret: 'must never be displayed' } }
    expect(errorMessage(error)).toBe('RPC call failed')
    expect(errorMessage(new Error('Native generation failed'))).toBe('Native generation failed')
    expect(errorMessage('Plain failure')).toBe('Plain failure')
    expect(errorMessage(42)).toBe('42')
    expect(errorMessage(null)).toBe('null')
    expect(errorMessage(undefined)).toBe('undefined')
    expect(errorMessage({ message: 7, data: error.data })).toBe('Unknown error.')
    expect(errorMessage({ data: error.data })).toBe('Unknown error.')
  })
  test('text and chart overviews retain the latest labeled phase by step rather than array order', () => {
    const snapshot = structuredClone(SNAPSHOT)
    snapshot.phases = [{ name: 'verify\u001b[31m fix\u001b[0m', start: 5, end: 9 }, { name: 'understand', start: 0, end: 4 }]
    expect(latestPhaseLabel(snapshot)).toBe('Latest phase: verify fix')
    expect(sections(snapshot, 0, 60).flatMap(section => section.lines).filter(line => line.startsWith('Latest phase:'))).toEqual(['Latest phase: verify fix'])
    snapshot.phases = []
    expect(latestPhaseLabel(snapshot)).toBeNull()
    expect(sections(snapshot, 0, 60).flatMap(section => section.lines).some(line => line.startsWith('Latest phase:'))).toBe(false)
  })

  test('Patterns keeps the ranked evidence, action and distinct valid steps together in all layouts', () => {
    const snap = structuredClone(SNAPSHOT)
    snap.patterns.insights = [{
      title: 'Repeated\nsearches', evidence: '3 attempts.', action: 'Narrow the search.',
      steps: [0, -2, 7, 7, 0.2, 18, 30],
    }]
    snap.patterns.tool_selection = [{ step: 0, command: 'cat file' }]
    snap.patterns.insights_zh = [{ ...snap.patterns.insights[0]!, title: '重复搜索', evidence: '搜索 3 次。', action: '缩小搜索范围。' }]
    for (const layout of ['text', 'terminal', 'desktop'] as const) {
      const view = sections(snap, 3, 36, layout)
      expect(view[0]).toEqual({
        title: '1. Repeated searches', lines: ['3 attempts.', '→ Narrow the search.'], citations: [0, 7, 18],
      })
      const translated = sections(snap, 3, 36, layout, false, 'zh-CN')
      expect(translated[0]).toEqual({
        title: '1. 重复搜索', lines: ['搜索 3 次。', '→ 缩小搜索范围。'], citations: [0, 7, 18],
      })
      expect(translated.at(-1)?.actions).toEqual(view.at(-1)?.actions)
      const body = view.flatMap(s => s.lines).join('\n')
      expect(body).toContain('/obs view hotspots')
      expect(body).not.toMatch(/cat file|Tool sequences|Most tokens/)
    }
  })

  test('Patterns keeps native step prices in the footer, separate from ranked findings', () => {
    const snap = structuredClone(SNAPSHOT)
    snap.engine_usage = { cost: { usd: 23.45 } }
    snap.patterns.hotspots = {
      costliest: [{ index: 8, usd: 1.42 }, { index: 5, usd: .003, source: 'estimate' },
        { index: 0, usd: 0 }, { index: 3, usd: null }],
    }
    const finding = { title: 'Slow step', evidence: 'Long wait.', action: 'Inspect timing.', steps: [7] }
    for (const insights of [[], [finding]]) {
      snap.patterns.insights = insights
      for (const layout of ['text', 'terminal', 'desktop'] as const) {
        const view = sections(snap, 3, 36, layout)
        const footer = view[insights.length]!
        expect(footer.title).toBe(insights.length ? 'Explore' : 'Patterns')
        expect(footer.lines).toContain('Highest cost · #8 $1.42 · #5 ~$0.0030 · #0 $0.00')
        expect(view.flatMap(s => s.citations ?? [])).toEqual(insights.length ? [7] : [])
      }
    }
    snap.patterns.hotspots = {}
    expect(sections(snap, 3, 36).flatMap(s => s.lines).join(' ')).not.toContain('Highest cost')
  })

  test('Patterns separates an empty ranking from restricted or unavailable evidence', () => {
    const snap = structuredClone(SNAPSHOT)
    snap.patterns.insights = []
    snap.availability = {}
    const view = () => sections(snap, 3, 44)[0]!
    expect(view().lines).toContain('No recurring problems or unusual spikes found.')
    snap.availability.token_usage = { status: 'partial', fields: Object.fromEntries(
      ['total', 'input', 'cache_read', 'cache_write'].map(field => ['tokens.' + field, { status: 'observed' }]),
    ) }
    expect(view().title).toBe('Patterns')
    snap.availability.step_durations = { status: 'unavailable' }
    expect(view().title).toBe('Partial data')
    snap.availability = {}
    snap.availability.failure_patterns = { status: 'unavailable' }
    expect(view().title).toBe('Partial data')
    expect(view().lines.join(' ')).toContain('/obs view data_quality')
    for (const name of Object.keys(snap.patterns)) snap.availability[name] = { status: 'unavailable' }
    expect(view().title).toBe('Patterns unavailable')
    expect(view().lines.join(' ')).not.toMatch(/No recurring|hotspots/)
  })

  test('Patterns ranks known costs and tokens without leaking raw detector fields in any layout', () => {
    const snap = structuredClone(SNAPSHOT)
    snap.patterns.hotspots = {
      heaviest: [{ index: 12, tokens_total: 19000 }, { index: 0, role: 'user', tokens_total: 0 }],
      costliest: [{ index: 4, usd: 1.42 }, { index: 9, usd: .003 }, { index: 7, usd: .00001 }, { index: 6, usd: null }],
    }
    snap.patterns.failure_patterns = [{ cluster_label: 'Read failed', recovery_path: ['Search', 'Read'], steps: [3] }]
    snap.patterns.tool_selection = [{ step: 4, command: 'cat file', pattern: '^cat' }]
    for (const layout of ['text', 'terminal', 'desktop'] as const) {
      const view = sections(snap, 3, 50, layout)
      expect(view[0]).toEqual({ title: 'Hotspots', lines: [
        'Most tokens · #12 19k', 'Highest cost · #4 $1.42 · #9 $0.0030 · #7 <$0.0001 · #6 —',
      ] })
      const text = view.flatMap(section => section.lines).join('\n')
      expect(text).toContain('step 3 · recovery via Search → Read')
      expect(text).toContain('Step 4 · cat file · try Read')
      expect(text).not.toMatch(/cluster.label|recovery.path|\^cat|tokens_total|\["Search"/)
    }
  })

  test('every tab keeps its diagnostic data and full issue evidence', () => {
    expect(TABS).toEqual(['Overview', 'Tools', 'Issues', 'Patterns', 'Agents', 'Context', 'Timeline'])
    for (let tab = 0; tab < TABS.length; tab++) {
      const view = sections(SNAPSHOT, tab, 32)
      expect(view.length).toBeGreaterThan(0)
      expect(view.flatMap(section => section.lines).join('\n').length).toBeGreaterThan(0)
    }
    const issues = sections(SNAPSHOT, 2, 32).flatMap(section => section.lines).join('\n')
    for (const issue of SNAPSHOT.issues) {
      expect(issues).toContain(issue.evidence)
      expect(issues).toContain(issue.detail)
      expect(issues).toContain(issue.why)
      expect(issues).toContain(issue.steps.join(', '))
    }
    const tools = sections(SNAPSHOT, 1, 32).flatMap(section => section.lines).join('\n')
    for (const row of SNAPSHOT.tools.by_tool) expect(tools).toContain(row.tool)
    const agents = sections(SNAPSHOT, 4, 32).flatMap(section => section.lines).join('\n')
    for (const row of SNAPSHOT.agents) expect(agents).toContain(row.label)
    expect(sections(SNAPSHOT, 5, 32)[0]?.lines.join('\n')).toContain('71.2%')
  })

  test('only the text-only terminal needs replacement plots and chart metadata', () => {
    const snapshot = structuredClone(SNAPSHOT)
    snapshot.context.window_note = 'Approximate window.'
    const lines = (tab: number, layout: 'text' | 'terminal') =>
      sections(snapshot, tab, 42, layout).flatMap(section => section.lines).join('\n')
    expect(lines(1, 'text')).toContain('━')
    expect(lines(4, 'text')).toContain('/obs view agent_swimlane')
    expect(lines(5, 'text')).toContain('Approximate window.')
    const tools = lines(1, 'terminal'), agents = lines(4, 'terminal'), context = lines(5, 'terminal')
    expect(tools).not.toContain('━')
    expect(tools).toContain('196 calls')
    expect(tools).toContain('reads')
    expect(agents).not.toContain('/obs view agent_swimlane')
    expect(agents).toContain(snapshot.agents[0]!.label)
    expect(context).not.toMatch(/Window source|Approximate window|[▁▂▃▄▅▆▇█]/)
    expect(context).toContain('tokens in context')
    expect(context).toContain('largest drop')
    expect(context).toContain('cache write')
  })

  test('agent spawn origins retain step zero and omit unknown origins', () => {
    const snapshot = structuredClone(SNAPSHOT)
    for (const step of [0, 6]) {
      snapshot.agents[0]!.spawned_by_step = step
      expect(sections(snapshot, 4, 40)[0]?.lines).toContain(`Spawned at step #${step}`)
    }
    snapshot.agents[0]!.spawned_by_step = null
    expect(sections(snapshot, 4, 40)[0]?.lines.some(line => line.startsWith('Spawned at step'))).toBe(false)
    delete snapshot.agents[0]!.spawned_by_step
    expect(sections(snapshot, 4, 40)[0]?.lines.some(line => line.startsWith('Spawned at step'))).toBe(false)
  })

  test('unknown usage stays unknown; native reported cost includes a true zero', () => {
    const snapshot = structuredClone(SNAPSHOT)
    snapshot.context.current_pct = null
    snapshot.engine_usage = { context: { window: 200_000 }, cost: { usd: 0 } }
    const values = metrics(snapshot)
    expect(values.find(row => row.label === 'Context')?.value).toBe('—')
    expect(values.find(row => row.label === 'Cost')?.value).toBe('$0.00')
    delete snapshot.engine_usage
    expect(metrics(snapshot).some(row => row.label === 'Cost')).toBe(false)
    expect(statusLine(snapshot).text).toContain('ctx —')
    expect(statusLine({ schema_version: 1, empty: true, reason: 'Not yet', transcript: { path: '' } }).text).toContain('waiting')
  })

  test('status line exposes alert text in plain mode, colors anomalies and marks saved data', () => {
    const snap = structuredClone(SNAPSHOT)
    snap.engine_usage = { cost: { usd: 1.42 } }
    expect(statusLine(snap)).toMatchObject({ tone: 'danger' })
    const text = statusLine(snap).text
    for (const fragment of ['ctx 71%', '$1.42', '7 failed', 'edit loop', '4.8M tok']) expect(text).toContain(fragment)
    expect(text).not.toContain('hooks/')
    expect(statusLine(snap, 42, true).text).toStartWith('Saved · ')
    expect(statusLine(snap, 42, true).text.length).toBeLessThanOrEqual(42)
    snap.tools.failed = 0
    snap.context.current_pct = 80
    expect(statusLine(snap).tone).toBeUndefined()
    snap.context.current_pct = 81
    expect(statusLine(snap).tone).toBe('warning')
  })

  test('no calls are not a measured failure rate', () => {
    const snap = { ...ZERO_SNAPSHOT, tools: { ...ZERO_SNAPSHOT.tools, calls: 0, success_rate: null, by_tool: [] } }
    expect(metrics(snap).find(metric => metric.label === 'Tools')?.detail).toBe('No calls')
    expect(sections(snap, 1, 40, 'terminal')[0]?.lines).toEqual(['No calls'])
  })

  test('elapsed consistently formats seconds regardless of upstream labels', () => {
    const elapsed = (wall_clock_s: number | null, wall_clock_fmt?: string | null) =>
      metrics({ ...SNAPSHOT, timing: { ...SNAPSHOT.timing, wall_clock_s, wall_clock_fmt } }).find(row => row.label === 'Elapsed')
    expect(elapsed(1_225_440, '14d 4h')).toEqual({ label: 'Elapsed', value: '14d04h', detail: 'p95 31s' })
    expect(elapsed(104.714, '1m 45s')?.value).toBe('1m45s')
    expect(elapsed(104.714)?.value).toBe('1m45s')
    expect(elapsed(null, null)?.value).toBe('—')
    expect(elapsed(0, '0s')?.value).toBe('0.0s')
    expect(elapsed(245, '4m 5s')?.value).toBe('4m05s')
  })

  test('partial evidence keeps unknown tool outcomes separate from zero observed failures in every view', () => {
    const original = JSON.stringify(PARTIAL_SNAPSHOT)
    const values = metrics(PARTIAL_SNAPSHOT)
    expect(values.find(row => row.label === 'Tokens')?.value).toBe('—')
    expect(values.find(row => row.label === 'Tools')?.detail).toContain('0 observed failures · 1 unknown outcome')
    expect(values.find(row => row.label === 'Cache read')?.value).toBe('—')
    expect(statusLine(PARTIAL_SNAPSHOT).text).toContain('0 failed + 1 unknown')
    for (let tab = 0; tab < TABS.length; tab++) {
      const text = sections(PARTIAL_SNAPSHOT, tab, 32).flatMap(section => section.lines).join('\n')
      expect(text).not.toMatch(/\b(?:null|undefined|NaN)\b/)
    }
    const overview = sections(PARTIAL_SNAPSHOT, 0, 80)
    expect(overview.find(section => section.title === 'Health')?.lines.join('\n')).toContain('— Tool success')
    expect(overview.find(section => section.title === 'Data quality')?.lines.join('\n')).toContain('Token total incomplete')
    expect(overview.find(section => section.title.startsWith('Trends'))?.lines[0]).toBe('Tokens/step —▁—')
    expect(sections(PARTIAL_SNAPSHOT, 3, 32)[0]?.lines[0]).toContain('Patterns unavailable: required evidence was not recorded')
    expect(sections(PARTIAL_SNAPSHOT, 4, 32)[0]?.lines.join('\n')).toContain('0 observed failures · 1 unknown outcome')
    expect(sections(PARTIAL_SNAPSHOT, 6, 32)[0]?.lines.join('\n')).toContain('— tokens')
    expect(JSON.stringify(PARTIAL_SNAPSHOT)).toBe(original)
  })

  test('all-unknown measurements and measured zeros produce different metrics and trend glyphs', () => {
    expect(metrics(UNKNOWN_SNAPSHOT).find(row => row.label === 'Tokens')?.value).toBe('—')
    expect(sections(UNKNOWN_SNAPSHOT, 0, 80).find(section => section.title.startsWith('Trends'))?.lines[0]).toBe('Tokens/step —')
    expect(metrics(ZERO_SNAPSHOT).find(row => row.label === 'Tokens')?.value).toBe('0')
    expect(metrics(ZERO_SNAPSHOT).find(row => row.label === 'Tools')?.detail).toBe('100% success · 0 failed')
    expect(sections(ZERO_SNAPSHOT, 0, 80).find(section => section.title.startsWith('Trends'))?.lines[0]).toBe('Tokens/step ▁')
    const quality = sections(ZERO_SNAPSHOT, 0, 80).find(section => section.title === 'Data quality')?.lines.join('\n')
    expect(quality).toBeUndefined()
    const partial = { ...ZERO_SNAPSHOT, tokens: { ...ZERO_SNAPSHOT.tokens, reasoning: null } }
    expect(sections(partial, 0, 80).find(section => section.title === 'Data quality')?.lines).toEqual(['! Partial data'])
  })

  test('partial evidence qualifies empty issue results and uses singular and plural counts', () => {
    const overview = sections(PARTIAL_SNAPSHOT, 0, 80)
    expect(overview.find(section => section.title === 'Top issues')?.lines).toEqual(['No observed issues.'])
    expect(sections(PARTIAL_SNAPSHOT, 2, 80)[0]?.lines).toEqual(['No observed issues.'])
    expect(overview.find(section => section.title === 'Data quality')?.lines[0]).toBe('! Token total incomplete · 1 unknown tool outcome')
    const plural = { ...PARTIAL_SNAPSHOT, tools: { ...PARTIAL_SNAPSHOT.tools, unknown: 2 }, data_quality: { ...PARTIAL_SNAPSHOT.data_quality!, fields: { ...PARTIAL_SNAPSHOT.data_quality!.fields, 'tokens.output': { status: 'unavailable' as const }, duration: { status: 'partial' as const }, text: { status: 'unknown' as const } } } }
    expect(sections(plural, 0, 80).find(section => section.title === 'Data quality')?.lines[0]).toBe('! Token total incomplete · 2 unknown tool outcomes')
  })

  test('normal empty sessions explain how to get started while retaining specific error reasons', () => {
    const snapshot = { schema_version: 1 as const, empty: true as const, reason: 'no trajectory steps found (detected format: opencode)', transcript: { path: '' } }
    expect(sections(snapshot, 0, 80)[0]?.lines).toEqual(['Nothing to analyze yet. Start a turn or choose a captured session with /obs sessions.'])
    expect(sections({ ...snapshot, reason: 'Capture was removed.' }, 0, 80)[0]?.lines).toEqual(['Capture was removed.'])
  })

  test('sanitizes previews, labels, notes and empty reasons without mutating source', () => {
    const snapshot = structuredClone(SNAPSHOT)
    snapshot.issues[0]!.evidence = '\u001b[31mtool\u001b[0m\u0000\u001b]8;;https://example.org\u0007link\u001b]8;;\u0007'
    snapshot.trajviz.warnings = ['bad\u001b[2J note\ud800']
    const rendered = sections(snapshot, 2, 40).flatMap(section => section.lines).join('\n')
    expect(rendered).toContain('toollink')
    expect(rendered).not.toMatch(/[\u0000\u001b]/)
    expect(rendered).toContain('note�')
    expect(snapshot.issues[0]!.evidence).toContain('\u001b[31m')
    expect(sections({ schema_version: 1, empty: true, reason: '\u001b[2JEmpty', transcript: { path: '' } }, 0, 10)[0]?.lines).toEqual(['Empty'])
    expect(safeText('日本語\t😀\r\ntext')).toBe('日本語  😀\ntext')
    expect(safeText('x\u001b]title cut')).toBe('x')
  })

  test('names blank comparison headers without changing the saved table', () => {
    const table = '| | reference | candidate |\n|---|---|---|\n| finished | yes | no |'
    const result = { text: table, data: { inline: { table } } }
    expect(commandText(result)).toContain('Metric    reference  candidate')
    expect(commandText(result, 22)).toBe('1.\nMetric: finished\nreference: yes\ncandidate: no')
    expect(result.text).toBe(table)
    expect(result.data.inline.table).toBe(table)
    expect(commandText({ text: '| | |\n|---|---|\n| tokens | unknown |', data: {} }, 6)).toBe('1.\nMetric: tokens\nValue: unknown')
  })

  test('comparison tables reflow at exact cell boundaries without changing the export or adjacent results', () => {
    const table = '| | reference | compared |\n|---|---|---|\n| 工具调用次数 | 5,124 | 12 |\n| tokens | — | 127 |'
    const doc = { text: 'Run A → Run B\n\n' + table + '\n\nNotes', data: { path: 'compare.json' } }
    const display = commandDisplay(doc)
    for (const measure of [undefined, Bun.stringWidth]) {
      const columns = resultText(display, 33, measure)
      expect(columns).toStartWith('Run A → Run B\n\nMetric')
      expect(columns).toContain('工具调用次数      5,124        12')
      expect(columns).toEndWith('127\n\nNotes')
      for (const line of columns.split('\n').slice(2, 6)) expect(Bun.stringWidth(line)).toBe(33)
      expect(resultText(display, 32, measure)).toContain('Metric: 工具调用次数\nreference: 5,124\ncompared: 12')
    }
    expect(doc.text).toContain(table)
    expect(resultText(undefined, 80)).toBe('')
  })

  test('renders wide view tables as row cards, preserving escaped pipes and source exports', () => {
    const table = '| step | tool_name | command |\n|---|---|---|\n| 1 | bash | cat a \\| sort |\n| 2 | read | a.py |'
    const result = { text: `Tools · 2 rows\n${table}\nFull view: /tmp/tools.json`, data: { inline: { table } } }
    const rendered = commandText(result, 20)
    expect(rendered).toContain('step: 1\ntool name: bash\ncommand: cat a | sort')
    expect(rendered).toContain('step: 2\ntool name: read\ncommand: a.py')
    expect(rendered).toContain('Full view: /tmp/tools.json')
    expect(result.data.inline.table).toBe(table)
    expect(commandText({ text: '[{"step":1}]', data: result.data })).toBe('[{"step":1}]')
    expect(commandText({ text: table, data: { path: 'scorecard.md' } }, 20)).toContain('tool name: bash')
    const fenced = `Example:\n\`\`\`text\n${table}\n\`\`\``
    expect(commandText({ text: fenced, data: {} })).toBe(fenced)
    const nested = `\`\`\`\`markdown\n\`\`\`\n${table}\n\`\`\`\`\n`
    expect(commandText({ text: nested, data: {} })).toBe(nested)
  })
})

describe('bounded terminal figures', () => {
  test('keeps spikes and missing samples within requested columns', () => {
    expect(trend([1, 100, 1, 1, 1, 1], 2)).toHaveLength(2)
    expect(trend([1, 100, 1, 1, 1, 1], 2)).toStartWith('█')
    expect(trend([null, null], 10)).toBe('——')
    expect(trend([], 10)).toBe('No samples')
    expect(trend([0, 0], 0)).toBe('▁')
    expect(trend(Array.from({ length: 400 }, (_, i) => i), 100)).toHaveLength(48)
  })

  test('context distinguishes sub-percent token shares from zero and unreported counts', () => {
    const tokens = { total: 39_070, input: 11_648, output: 414, cache_read: 27_008, cache_write: 0, reasoning: 63 }
    const rows = tokenBreakdown(tokens)!
    expect(rows.find(r => r.label === 'reasoning')?.share).toBe('0.2%')
    expect(rows.find(r => r.label === 'cache write')?.share).toBe('0%')
    expect(tokenBreakdown({ ...tokens, reasoning: 1 })!.find(r => r.label === 'reasoning')?.share).toBe('<0.1%')
    expect(tokenBreakdown({ ...tokens, reasoning: null })!.find(r => r.label === 'reasoning')).toMatchObject({ value: '—', share: '', ratio: null })
    expect(tokenBreakdown({ ...tokens, total: 0 })).toBeNull()
  })

  test('formats thresholds without impossible clock values', () => {
    expect(percent(0)).toBe('0%')
    expect(percent(0.01)).toBe('<0.1%')
    expect(percent(0.12)).toBe('0.1%')
    expect(compact(999)).toBe('999')
    expect(compact(999.5)).toBe('1k')
    expect(compact(1_200_000)).toBe('1.2M')
    expect(duration(59.5)).toBe('1m00s')
    expect(duration(3599.5)).toBe('1h00m')
    expect(duration(null)).toBe('—')
    expect(percent(Number.NaN)).toBe('—')
  })

  test('clean Agents rows omit 0 failed and Tools clips long paths at narrow width', () => {
    const snap = structuredClone(SNAPSHOT)
    snap.agents = [
      { ...snap.agents[0]!, label: 'main', errors: 0, observed_errors: 0, unknown_outcomes: 0 },
      { ...snap.agents[0]!, id: 'sub', label: 'worker', errors: 2, observed_errors: 2, unknown_outcomes: 0 },
    ]
    const agentsLines = sections(snap, 4, 72).flatMap(s => s.lines).join('\n')
    expect(agentsLines).not.toMatch(/\b0 failed\b/)
    expect(agentsLines).toContain('2 failed')
    snap.files.top = [{ file: '/private/tmp/workspace/packages/core/src/main/java/com/example/JsonObjectTest.java', reads: 3, writes: 1 }]
    const narrowTools = sections(snap, 1, 48).find(s => s.title === 'Files')?.lines.join('\n') ?? ''
    expect(narrowTools).toContain('…/')
    expect(narrowTools).toContain('JsonObjectTest.java')
  })

  test('both Desktop pane guides cover mouse actions and focused shortcuts', async () => {
    const { commandHelp } = await import('../src/shared/help.js')
    for (const host of ['opencode2-rune', 'opencode2-desktop'] as const) {
      const pane = commandHelp(host, 'pane')
      expect(pane).toContain('open Details')
      expect(pane).toContain('f expand · l last · c cancel · / command · ? help')
      expect(pane).toContain('shortcuts pause in the command field')
      expect(pane).not.toContain('j/k')
    }
  })
})

test('both OpenCode terminals use the same compact and expanded tab names in both languages', () => {
  expect(terminalTabs(56, 0).labels.join(' ')).toBe('▸1 Main 2 Tools 3 Issues 4 Pat 5 Agt 6 Ctx 7 Log')
  expect(terminalTabs(56, 6, 0, true, 'zh-CN').labels.join(' ')).toBe('1 概览 2 工具 3 问题 4 模式 5 代理 6 窗口 >7 时序')
  expect(terminalTabs(48, 0, 0, false, 'zh-CN').labels.join(' ')).toBe('▸1概览 2工具 3问题 4模式 5代理 6窗口 7时序')
  expect(terminalTabs(36, 0, 0, false, 'zh-CN').labels.join(' ')).toContain('6窗')
  expect(terminalTabs(96, 6).labels.at(-1)).toBe('▸7 Timeline')
  expect(terminalTabs(96, 6, 0, false, 'zh-CN').labels.at(-1)).toBe('▸7 时间线')
})

test('the selected tab and even very large counts fit one line on both terminals', () => {
  for (let width = 8; width <= 110; width++) for (let active = 0; active < 7; active++) {
    for (const ascii of [false, true]) {
      const { labels, gap } = terminalTabs(width, active, 3758, ascii)
      expect(labels[active]?.startsWith((ascii ? '>' : '▸') + (active + 1))).toBe(true)
      expect(Bun.stringWidth(labels.join(' '.repeat(gap)))).toBeLessThanOrEqual(width)
      if (width >= 21) expect(labels.every(label => /[A-Za-z]/.test(label))).toBe(true)
    }
  }
})

test('Chinese tabs budget terminal cells and never change command IDs or transcript text', () => {
  for (let width = 8; width <= 110; width++) {
    const { labels, gap } = terminalTabs(width, 2, 1789, false, 'zh-CN')
    expect(Bun.stringWidth(labels.join(' '.repeat(gap)))).toBeLessThanOrEqual(width)
    expect(labels[2]?.startsWith('▸3')).toBe(true)
    if (width >= 56) expect(labels.join(' ')).toContain('问题')
  }
  for (const saved of [true, false]) {
    for (let width = 12; width <= 80; width++) {
      expect(Bun.stringWidth(statusLine(SNAPSHOT, width, saved, 'zh-CN').text)).toBeLessThanOrEqual(width)
    }
  }
  expect(sections(PARTIAL_SNAPSHOT, 0, 56, 'text', false, 'zh-CN').find(s => s.title === 'Data quality')?.lines)
    .toEqual(['! 令牌总量不完整 · 1 次工具调用结果未知'])
  const snapshot = structuredClone(SNAPSHOT)
  snapshot.timeline.at(-1)!.preview = 'Tools · Issues · 7 failed'
  const translated = sections(snapshot, 6, 56, 'terminal', false, 'zh-CN')[0]!
  expect(translated.lines).toContain('  Tools · Issues · 7 failed')
  expect(translated.stepAt).toEqual(sections(snapshot, 6, 56)[0]!.stepAt)
})

test('issueSteps deduplicates citations, workflow tables left-align text columns, and text-mode sections localize Agents and Issues in zh-CN', async () => {
  const { issueSteps } = await import('../src/tui-model.js')
  const { formatTables } = await import('../src/shared/terminal-tables.js')
  expect(issueSteps({ ...SNAPSHOT.issues[0]!, steps: [6, 23, 97, 97, 115, 23] })).toEqual([6, 23, 97, 115])
  const formatted = formatTables('| Step | Activity | Duration | Tokens |\n|---|---|---|---|\n| 0 | User | — | — |\n| 29 | Task | 13s | 85k |', 60)
  expect(formatted).toContain('0     User             —       —')
  expect(formatted).toContain('29    Task           13s     85k')
  const snap = structuredClone(SNAPSHOT)
  snap.issues[0]!.category = 'bash_read'
  snap.issues[0]!.steps = [6, 23, 97, 97, 115]
  snap.issues[0]!.title_zh = '通过命令行读取文件'
  snap.counts.issues = 9
  const issueText = sections(snap, 2, 72, 'text', false, 'zh-CN')[0]!.lines.join('\n')
  expect(issueText).toContain('通过命令行读取文件')
  expect(issueText).toContain('步骤 6, 23, 97, 115')
  expect(issueText).toContain('另有')
  const agentText = sections(snap, 4, 72, 'text', false, 'zh-CN')[0]!.lines.join('\n')
  expect(agentText).toContain('步')
  expect(agentText).toContain('令牌')
  expect(agentText).toContain('个工具')
  expect(agentText).not.toContain('Spawned at step')
})

test('resultTitle formats clean bilingual titles without leaking CLI flags or session paths', async () => {
  const { resultTitle } = await import('../src/tui-model.js')
  expect(resultTitle('step 66 --session "/Users/secret/run.jsonl"')).toBe('Step 66')
  expect(resultTitle('step 66 --session "/Users/secret/run.jsonl"', 'zh-CN')).toBe('步骤 66')
  expect(resultTitle('view workflow --session "/Users/secret/run.jsonl" --limit 25 --offset 0')).toBe('Full timeline')
  expect(resultTitle('view tool_usage --session "/Users/secret/run.jsonl"', 'zh-CN')).toBe('完整工具排名')
  expect(resultTitle('auto_fix --issue 5')).toBe('Fix preview #5')
  expect(resultTitle('auto_fix --issue 5', 'zh-CN')).toBe('修复预览 #5')
  expect(resultTitle('view hotspots --session "/Users/secret/run.jsonl"')).not.toContain('/Users/secret')
})

test('stepResultNavigation reconstructs flags safely and suppresses cycling on errors or out-of-range steps', async () => {
  const { stepResultNavigation } = await import('../src/tui-model.js')
  // Standard step command
  const basic = stepResultNavigation('step 4', SNAPSHOT)
  expect(basic?.prev).toBe(3)
  expect(basic?.next).toBe(5)
  expect(basic?.targetArgs(5)).toBe('step 5')
  // Flags preceding the step index and quoted step values
  const flagged = stepResultNavigation('step --session "/path/with spaces/run.jsonl" --session-id s1 "4"', SNAPSHOT, { hasResolvedTarget: true })
  expect(flagged?.prev).toBe(3)
  expect(flagged?.next).toBe(5)
  expect(flagged?.targetArgs(5)).toBe('step 5 --session "/path/with spaces/run.jsonl" --session-id "s1"')
  // Step 0 omits prev
  const zero = stepResultNavigation('step 0', SNAPSHOT)
  expect(zero?.prev).toBeUndefined()
  expect(zero?.next).toBe(1)
  // Failed jobs, unresolved explicit --session targets, and out-of-range steps suppress cycling
  expect(stepResultNavigation('step 4', SNAPSHOT, { error: true })).toBeUndefined()
  expect(stepResultNavigation('step 4 --session nonexistent', SNAPSHOT, { hasResolvedTarget: false })).toBeUndefined()
  expect(stepResultNavigation('step 9999', SNAPSHOT)).toBeUndefined()
})
