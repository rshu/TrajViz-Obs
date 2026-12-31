import { localizedIssue, tr, uiText, type Language } from '../../shared/language.js'
import { fmtCompact, fmtSecs, issueNumber, UNKNOWN } from '../../hooks/lib/display.js'
import { qualitySummary } from '../../shared/quality.js'
import { costText } from '../../shared/statusline.js'
import { activityDirection, activityRows, cellWidth, clipCells, failureBadge, findingSignal, lineGaugeParts, panePercent,
  priorityIndex, sectionRule, sessionReadings } from '../../shared/tui-widgets.js'
import { RuntimeUnavailable } from '../../opencode/src/runtime.js'
import { doctorArgs, doctorText, doctorUnavailable, type DoctorDoc } from '../../shared/doctor.js'
import type { EmptySnapshot, Snapshot } from '../../types/index.js'
import type { Backend } from './backend.js'
import type { HostClient, HostResponse } from './host.js'

type SessionQuery = { sessionID: string; directory: string }
type RequestOptions = { signal?: AbortSignal; throwOnError?: boolean }
export type TuiSession = {
  get(input: SessionQuery, options: RequestOptions): Promise<HostResponse<Record<string, unknown>>>
  messages(input: SessionQuery, options: RequestOptions): Promise<HostResponse<unknown[]>>
}

/** DevEco's TUI uses flat SDK arguments. The tool uses the legacy path/query shape.
 * Both feed the same captureSession validation and child-session discovery. */
export function terminalClient(session: TuiSession, directory: string): HostClient {
  return { session: {
    get: ({ path, signal, throwOnError }) => session.get({ directory, sessionID: path.id }, { signal, throwOnError }),
    messages: ({ path, signal, throwOnError }) => session.messages({ directory, sessionID: path.id }, { signal, throwOnError }),
  } }
}

const clean = (text: string) => Bun.stripANSI(text).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()
// DialogAlert has no scroller. Budget actual terminal rows, including long paths and CJK.
function excerpt(text: string, width: number, rows: number, ascii = process.env.TERM === 'dumb'): string {
  let rest = clean(text)
  const lines: string[] = []
  while (lines.length < rows - 1 && cellWidth(rest) > width) {
    const line = clipCells(rest, width, ascii).slice(0, -1) // Only the last row needs the ellipsis.
    if (!line) break
    const space = line.lastIndexOf(' ')
    const end = space >= line.length / 2 ? space : line.length
    lines.push(line.slice(0, end))
    rest = rest.slice(end).trimStart()
  }
  return [...lines, clipCells(rest, width, ascii)].join('\n')
}

function contextLine(context: Snapshot['context'], width: number, language: Language): string {
  const ascii = process.env.TERM === 'dumb'
  const current = Number.isFinite(context.current_pct)
  const value = current ? context.current_pct : context.peak_pct
  if (value == null || !Number.isFinite(value)) return clipCells(tr(language, 'Context') + ' ' + (ascii ? '-' : UNKNOWN), width, ascii)
  const label = tr(language, current ? 'Context' : 'Peak context') + (context.window_source === 'default' ? language === 'zh-CN' ? '估算' : ' est.' : '')
  const pct = panePercent(value)
  const cells = width - cellWidth(label + pct) - 2
  if (cells < 5) return clipCells(label + ' ' + pct, width, ascii)
  const bar = lineGaugeParts(value / 100, cells, ascii)
  return `${label} ${bar.filled}${bar.unfilled} ${pct}`
}

function dashboardHint(width: number, ...actions: string[]): string {
  const ascii = process.env.TERM === 'dumb'
  let hint = '/obs-dashboard'
  // Keep the first action if the optional help link would force a second row.
  for (const action of actions) {
    const extended = action + (ascii ? ' | ' : ' · ') + hint
    if (cellWidth(extended) > width) break
    hint = extended
  }
  return clipCells(hint, width, ascii)
}

function finding(issue: Snapshot['issues'][number], index: number, language: Language, includeStep: boolean) {
  const signal = findingSignal(issue, process.env.TERM === 'dumb', language)
  const step = issue.steps[0]
  const id = issueNumber(issue, index)
  const tag = id == null ? '' : `#${id} `
  const citation = includeStep && step != null ? `${tr(language, 'Step')} ${step} · ` : ''
  const prefix = signal.mark + (signal.tone === 'success' ? ' · ' : ' ')
  return { line: prefix + tag + citation + issue.title, tip: signal.tip }
}

function overview(snap: Snapshot | EmptySnapshot, width: number, language: Language): string {
  if (snap.empty || !snap.counts.assistant_steps) return excerpt(tr(language, 'Complete an assistant response in this session, then run /obs.'), width, 3)
  const { counts, context, tokens, tools, timing } = snap
  const ascii = process.env.TERM === 'dumb'
  const index = priorityIndex(snap.issues)
  const issue = snap.issues[index]
  const total = counts.issues ?? snap.issues.length
  const lead = issue && finding(issue, index, language, false)
  const step = issue?.steps[0]
  const headline = lead
    ? excerpt(lead.line, width, 2, ascii)
    : clipCells(ascii
      ? (snap.availability?.issues?.status === 'unavailable' ? '- ' + tr(language, 'Evidence unavailable') : '+ ' + tr(language, 'No issues flagged.'))
      : tr(language, snap.availability?.issues?.status === 'unavailable' ? '— Issues unavailable' : '✓ No issues flagged.'), width, ascii)
  const quality = qualitySummary(snap, language)
  const half = Math.max(0, Math.floor((width - 2) / 2))
  const cell = (key: string, value: string, cells: number) => {
    const label = clipCells(tr(language, key), cells - cellWidth(value) - 1)
    return label + ' '.repeat(Math.max(1, cells - cellWidth(label + value))) + value
  }
  const right = Math.max(0, width - half - 2)
  const pair = (key: string, value: string, other: string, reading: string) =>
    clipCells(cell(key, value, half) + '  ' + cell(other, reading, right), width, ascii)
  const { success, cache } = sessionReadings({ health: snap.health ?? [], tools, tokens })
  const split = width >= 48 && success !== UNKNOWN
  const usage = split ? contextLine(context, half, language) : ''
  const failed = failureBadge(tools.failed, language, ascii)
  const actions = total > 1 ? [`/obs-issues (${fmtCompact(total)})`, '/obs-help'] : ['/obs-help']
  const focus = [
    sectionRule(tr(language, issue ? 'Top issue' : 'Findings'), width, step == null ? '' : tr(language, 'Step') + ' ' + step, ascii),
    headline,
    ...(lead?.tip ? [excerpt((language === 'zh-CN' ? '建议 · ' : 'Next · ') + lead.tip, width, 2)] : []),
  ].join('\n')
  const session = tr(language, 'Session')
  const metrics = [
    failed && width < cellWidth(failed) + 14 ? clipCells(session + ' ' + failed, width, ascii) : sectionRule(session, width, failed, ascii),
    split ? usage + ' '.repeat(half - cellWidth(usage) + 2) + cell('Tool success', success, right) : contextLine(context, width, language),
    pair('Steps', fmtCompact(counts.assistant_steps), 'Tools', fmtCompact(tools.calls)),
    pair('Tokens', fmtCompact(tokens.total), half < 15 ? 'Time' : 'Elapsed', fmtSecs(timing.wall_clock_s)),
  ]
  // This fixed dialog has no scrollback. Protect warnings and the exit path
  // before spending any remaining rows on measured peaks and section spacing.
  const note = quality ? excerpt(quality, width, 2).split('\n') : []
  const room = 12 - focus.split('\n').length - metrics.length - note.length - 1
  const peaks = activityRows(snap, width, ascii, language).slice(0, Math.max(0, room))
  const showTitle = peaks.length > 0 && room > peaks.length
  const cost = costText(snap.engine_usage?.cost)
  const withCost = width >= 40 && (cache || cost !== UNKNOWN) && room > peaks.length + Number(showTitle)
  if (withCost) metrics.push(pair('Cost', cost, 'Cache', cache ?? UNKNOWN))
  const spare = room - peaks.length - Number(showTitle) - Number(withCost)
  return [
    focus,
    ...(spare > 0 ? [''] : []),
    ...metrics,
    ...(showTitle ? [sectionRule(tr(language, 'Activity'), width, activityDirection(language, ascii), ascii)] : []),
    ...peaks.map(row => `${row.label} ${row.chart} ${row.peak}`),
    ...note,
    ...(spare > 1 ? [''] : []),
    dashboardHint(width, ...actions),
  ].join('\n')
}

function patterns(snap: Snapshot, width: number, language: Language): string {
  const findings = language === 'zh-CN' ? snap.patterns?.insights_zh ?? snap.patterns?.insights : snap.patterns?.insights
  const top = findings?.[0]
  if (!top) return excerpt(tr(language, 'No clear patterns in the recorded steps yet.'), width, 2)
  return [
    sectionRule(tr(language, 'Pattern'), width, findings.length > 1 ? `1/${findings.length}` : '', process.env.TERM === 'dumb'),
    excerpt(top.title, width, 2),
    ...(top.steps.length ? [clipCells(tr(language, top.steps.length === 1 ? 'Step' : 'Steps') + ' ' + top.steps.join(', '), width)] : []),
    excerpt(top.evidence, width, 2),
    '',
    excerpt((language === 'zh-CN' ? '建议 · ' : 'Next · ') + top.action, width, 3),
    '',
    dashboardHint(width, findings.length > 1
      ? language === 'zh-CN' ? `全部 ${findings.length} 项` : `All ${findings.length} findings` : tr(language, 'Details')),
  ].join('\n')
}

function issues(snap: Snapshot, width: number, language: Language): string {
  const total = snap.counts.issues ?? snap.issues.length
  if (!snap.issues.length) {
    return excerpt(tr(language, snap.availability?.issues?.status === 'unavailable'
      ? '— Issues unavailable: required evidence was not recorded.'
      : '✓ No observed issues in this session.'), width, 3)
  }
  // Keep the same lead issue and source numbering as the overview, even when
  // a recovered error was ranked before a failure that still needs attention.
  const first = priorityIndex(snap.issues)
  const order = [first, ...snap.issues.keys()].filter((idx, i) => i === 0 || idx !== first)
  const ascii = process.env.TERM === 'dumb'
  const items = order.slice(0, 3).map(idx => finding(snap.issues[idx]!, idx, language, true))
  const rows = items.map(item => excerpt(item.line, width, 2))
  const tip = items[0]!.tip
  return [
    sectionRule(language === 'zh-CN' ? `问题 · 共 ${total} 项` : `Issues · ${total} total`, width, '', ascii),
    rows[0],
    ...(tip ? [excerpt((language === 'zh-CN' ? '建议 · ' : 'Next · ') + tip, width, 2)] : []),
    ...(rows.length > 1 ? [sectionRule(tr(language, 'Other issues'), width, '', ascii), ...rows.slice(1)] : []),
    '',
    dashboardHint(width, total > rows.length
      ? (language === 'zh-CN' ? `另有 ${total - rows.length} 项` : `+${total - rows.length} more`)
      : tr(language, 'Full evidence')),
  ].join('\n')
}

// Keep every command visible above the confirmation button in a 24-row terminal.
export const TUI_HELP = [
  'No chat turns · Esc to close',
  '/obs                 Overview',
  '/obs-issues          Ranked issues',
  '/obs-patterns        Top pattern',
  '/obs-dashboard       Open dashboard',
  '/obs-dashboard-stop  Stop dashboard',
  '/obs-doctor          Runtime health',
  '/obs-cancel          Cancel inspection',
  '/obs-update-check    Check updates',
  '/obs-update          Review update',
  '/obs-language        English / 简体中文',
  '/obs-help            Show commands',
].join('\n')

export async function doctor(backend: Backend, signal: AbortSignal, width: number): Promise<string> {
  const ascii = process.env.TERM === 'dumb'
  try {
    const raw = await backend.runtime.run<DoctorDoc>(doctorArgs('off'), signal)
    const doc: DoctorDoc = {
      ...raw,
      python: clean(raw.python),
      plugins: { ...raw.plugins, error: raw.plugins.error ? clean(raw.plugins.error) : null },
      reference_root: raw.reference_root ? clean(raw.reference_root) : null,
    }
    // The modal has a title and no scrollback. Long cache paths can push health checks offscreen.
    return doctorText(doc, { host: 'DevEco Code', llmMode: 'off', dashboard: '/obs-dashboard' })
      .replace(` at ${doc.trajviz.path}`, '')
      .split('\n').slice(2).map(line => clipCells(clean(line), width, ascii)).join('\n')
  } catch (error) {
    if (error instanceof RuntimeUnavailable) {
      return doctorUnavailable({ host: 'DevEco Code', setup: 'Run /obs to prepare the runtime.' })
        .split('\n').slice(2).map(line => clipCells(clean(line), width, ascii)).join('\n')
    }
    throw error
  }
}

export type Diagnostic = 'obs' | 'obs-issues' | 'obs-patterns' | 'obs-dashboard' | 'obs-dashboard-stop'

export async function diagnose(backend: Backend, sessionID: string, action: Diagnostic, signal: AbortSignal, width: number, language: Language = 'en') {
  const ascii = process.env.TERM === 'dumb'
  if (action === 'obs-dashboard-stop') {
    return clipCells(tr(language, await backend.stop(sessionID) ? 'Dashboard stopped.' : 'No TUI dashboard is running for this session.'), width, ascii)
  }
  if (action === 'obs-dashboard') {
    const { url } = await backend.dashboard(sessionID, backend.options.dashboardPort, signal)
    const ok = ascii ? '+' : '✓'
    return [
      sectionRule(tr(language, 'Dashboard · Running'), width, '', ascii),
      clipCells(language === 'zh-CN' ? `${ok} 打开 ${clean(url)}` : `${ok} Open ${clean(url)}`, width, ascii),
      '',
      clipCells(tr(language, 'Use Load to refresh this session.'), width, ascii),
      clipCells(language === 'zh-CN' ? '停止 · /obs-dashboard-stop' : 'Next: /obs-dashboard-stop', width, ascii),
    ].join('\n')
  }
  const raw = await backend.inspect(sessionID, 'snapshot', [], signal) as Snapshot | EmptySnapshot
  const snapshot = raw.empty || language === 'en' ? raw : { ...raw, issues: raw.issues.map(issue => localizedIssue(language, issue)) }
  if (!snapshot.empty && snapshot.counts.assistant_steps) {
    if (action === 'obs-issues') return issues(snapshot, width, language)
    if (action === 'obs-patterns') return patterns(snapshot, width, language)
  }
  return overview(snapshot, width, language)
}
