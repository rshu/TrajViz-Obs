import { fmtSecs, statusIcon, UNKNOWN } from '../../hooks/lib/display.js'
import { qualitySummary } from '../../shared/quality.js'
import { cellWidth, clipCells, lineGaugeParts, sectionRule } from '../../shared/tui-widgets.js'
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
const clip = (text: string, max: number) => {
  const chars = Array.from(clean(text))
  return chars.length <= max ? chars.join('') : chars.slice(0, max - 1).join('') + '…'
}

/** DialogAlert has no scroller. Leave room for the primary finding and one next action. */
function overview(snap: Snapshot | EmptySnapshot): string {
  if (snap.empty || !snap.counts.assistant_steps) return 'Complete an assistant response in this session, then run /obs.'
  const { counts, context, tokens, tools, timing } = snap
  const issue = snap.issues[0]
  const totalIssues = snap.counts.issues ?? snap.issues.length
  const pctVal = typeof context.current_pct === 'number' && Number.isFinite(context.current_pct)
    ? context.current_pct
    : typeof context.peak_pct === 'number' && Number.isFinite(context.peak_pct) ? context.peak_pct : null
  const pctPrefix = !(typeof context.current_pct === 'number' && Number.isFinite(context.current_pct)) && pctVal != null ? 'peak ' : ''
  const pct = pctVal == null ? UNKNOWN : `${pctPrefix}${context.window_source === 'default' ? '~' : ''}${+pctVal.toFixed(1)}%`
  const line1Base = `Steps ${counts.assistant_steps} · Elapsed ${fmtSecs(timing.wall_clock_s)} · Context ${pct}`
  const gaugeW = pctVal == null ? 0 : Math.min(10, Math.max(0, 54 - line1Base.length - 1))
  const gauge = gaugeW >= 5 && pctVal != null ? (() => {
    const parts = lineGaugeParts(pctVal / 100, gaugeW)
    return ` ${parts.filled}${parts.unfilled}`
  })() : ''
  const unknownNote = tools.unknown ? ` · ${tools.unknown} unknown` : ''
  const quality = qualitySummary(snap)
  const step = issue?.steps[0]
  const suggestion = issue?.suggestion || issue?.why
  return [
    sectionRule('Session', 54),
    `${line1Base}${gauge}`,
    `Tokens ${tokens.total?.toLocaleString('en-US') ?? UNKNOWN} · Tools ${tools.calls} · ${tools.failed ?? UNKNOWN} failed${unknownNote}`,
    ...(quality ? [quality] : []),
    '',
    sectionRule('Findings', 54, totalIssues ? `${totalIssues} total` : ''),
    issue ? `${statusIcon(issue.kind === 'error' ? 'error' : 'warning')} Top issue${step == null ? '' : ' at step ' + step} · ${clip(issue.title, 86)}` : snap.availability?.issues?.status === 'unavailable' ? '— Issues unavailable' : '✓ No issues flagged.',
    ...(suggestion ? [`Suggestion · ${clip(suggestion, 132)}`] : []),
    '',
    'Next: /obs-dashboard',
  ].join('\n')
}

function patterns(snap: Snapshot): string {
  const findings = snap.patterns?.insights
  const top = findings?.[0]
  if (!top) return 'No clear patterns in the recorded steps yet.'
  return [
    sectionRule('Pattern', 54, findings.length > 1 ? `1/${findings.length}` : ''),
    clip(top.title, 86),
    ...(top.steps.length ? [(top.steps.length === 1 ? 'Step ' : 'Steps ') + top.steps.join(', ')] : []),
    clip(top.evidence, 160),
    '',
    'Next · ' + clip(top.action, 160),
    '',
    (findings.length > 1 ? `All ${findings.length} findings` : 'Details') + ' · /obs-dashboard',
  ].join('\n')
}

function issues(snap: Snapshot): string {
  const total = snap.counts.issues ?? snap.issues.length
  if (!snap.issues.length) {
    return snap.availability?.issues?.status === 'unavailable'
      ? '— Issues unavailable: required evidence was not recorded.'
      : '✓ No observed issues in this session.'
  }
  const rows = snap.issues.slice(0, 3).map((issue, idx) => {
    const icon = statusIcon(issue.kind === 'error' ? 'error' : 'warning')
    const step = issue.steps[0]
    const prefix = `${icon} ${idx + 1}. `
    const stepPart = step == null ? '' : ` (step ${step})`
    const budget = Math.max(10, 54 - cellWidth(prefix) - cellWidth(stepPart))
    return `${prefix}${clipCells(clean(issue.title), budget)}${stepPart}`
  })
  const more = total > 3 ? `+${total - 3} more · /obs-dashboard` : ''
  const tip = snap.issues[0]?.suggestion || snap.issues[0]?.why
  return [
    sectionRule(`Issues · ${total} total`, 54),
    ...rows,
    ...(more ? [more] : []),
    ...(tip ? ['', 'Try · ' + clip(tip, 132)] : []),
    '',
    'Full evidence · /obs-dashboard',
  ].join('\n')
}

export const TUI_HELP = [
  'TrajViz Obs · DevEco TUI (read-only, no model turn)',
  '',
  sectionRule('Diagnostics', 54),
  '  /obs                Session overview and top issue',
  '  /obs-issues         Ranked issues and top suggestion',
  '  /obs-patterns       Top pattern and next action',
  '  /obs-doctor         Runtime and feature health',
  '',
  sectionRule('Dashboard', 54),
  '  /obs-dashboard      Launch local browser dashboard',
  '  /obs-dashboard-stop Stop this session’s dashboard',
  '',
  sectionRule('Maintenance', 54),
  '  /obs-cancel         Cancel a running inspection',
  '  /obs-update-check   Check for plugin updates',
  '  /obs-update         Review and apply a local update',
  '  /obs-help           Show this command list',
].join('\n')

export async function doctor(backend: Backend, signal: AbortSignal): Promise<string> {
  try {
    const doc = await backend.runtime.run<DoctorDoc>(doctorArgs('off'), signal)
    return doctorText(doc, { host: 'DevEco Code', llmMode: 'off', dashboard: '/obs-dashboard' })
  } catch (error) {
    if (error instanceof RuntimeUnavailable) {
      return doctorUnavailable({ host: 'DevEco Code', setup: 'Run /obs in the terminal to prepare the runtime.' })
    }
    throw error
  }
}

export type Diagnostic = 'obs' | 'obs-issues' | 'obs-patterns' | 'obs-dashboard' | 'obs-dashboard-stop'

export async function diagnose(backend: Backend, sessionID: string, action: Diagnostic, signal: AbortSignal) {
  if (action === 'obs-dashboard-stop') {
    return await backend.stop(sessionID) ? 'Dashboard stopped.' : 'No TUI dashboard is running for this session.'
  }
  if (action === 'obs-dashboard') {
    const { url } = await backend.dashboard(sessionID, backend.options.dashboardPort, signal)
    return [
      sectionRule('Dashboard · Running', 54),
      `✓ Open ${url}`,
      '',
      'Use Load to refresh this session.',
      'Next: /obs-dashboard-stop',
    ].join('\n')
  }
  const snapshot = await backend.inspect(sessionID, 'snapshot', [], signal) as Snapshot | EmptySnapshot
  if (!snapshot.empty && snapshot.counts.assistant_steps) {
    if (action === 'obs-issues') return issues(snapshot)
    if (action === 'obs-patterns') return patterns(snapshot)
  }
  return overview(snapshot)
}
