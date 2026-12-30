// Pure presentation helpers shared by Claude Code, OpenCode and Pi.
export const UNKNOWN = '—'

/** The ranked findings are a reading aid. The exported view stays in TrajViz's raw format. */
export function patternsText(series: string): string {
  return `Patterns\n${series}\n\nRaw hotspots · rerun with --json`
}

type Finding = { issue_id?: number | null; auto_fix_id?: number | null; title: string }

type CursorIssue = {
  category?: string; kind: string; title: string; detail: string; evidence: string; steps: readonly number[]
}

// Rollups rewrite their counts and step ranges as Watch collects more evidence.
// Keep the query or path for independent calls that began on the same step.
function issueIdentity(issue: CursorIssue) {
  const { kind, evidence } = issue
  const firstStep = issue.steps.find(step => Number.isSafeInteger(step) && step >= 0)
  // Recovery changes the advice, not the failure that the user is inspecting.
  const category = issue.category === 'recovered_error' ? 'tool_errors' : issue.category
  let title = category === 'cascade' ? '' : issue.title.replace(/ \(\d+×\)$/, '')
  if (category === 'system_error') title = title.replace(/^(?:Frequent system errors|System error): /, '')
  let detail = issue.detail
  switch (category) {
    case 'fruitless': case 'oversized_output': case 'stalled_plan': case 'unvalidated_writes':
    case 'compaction_grew': case 'compaction_premature': case 'edit_thrash': case 'cascade':
      detail = ''
      break
    case 'blind_retry':
      detail = detail.replace(/^\d+ of \d+ identical attempts failed — /, '')
      break
    case 'redundant_reread':
      detail = detail.replace(/ re-read \d+×(?: with no write or compaction in between \(steps [\d, ]+\)|.*…)$/, '')
      break
  }
  return JSON.stringify([kind, category, title, firstStep, evidence, detail])
}

/** Follow the original detector and evidence through rank and language changes.
 * Restrict these keys to pane memory. The displayed ID comes from the latest snapshot. */
export function issueCursorKeys(issues: readonly CursorIssue[]): string[] {
  const occurrences = new Map<string, number>()
  return issues.map(issue => {
    const identity = issueIdentity(issue)
    const occurrence = occurrences.get(identity) ?? 0
    occurrences.set(identity, occurrence + 1)
    return occurrence + ':' + identity
  })
}

/** Only a matching, typed approval target can offer an action. Never use an array index. */
export function autoFixId(issue: Finding): number | undefined {
  const id = issue.auto_fix_id
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || id > 9_999_999) return
  if (issue.issue_id !== undefined && issue.issue_id !== id) return
  return id
}

/** Prefer the dashboard/export ID. A legacy snapshot can only number its local list. */
export function issueNumber(issue: Finding, index: number): number | undefined {
  if (issue.issue_id === undefined) return autoFixId(issue) ?? index + 1
  return typeof issue.issue_id === 'number' && Number.isSafeInteger(issue.issue_id) && issue.issue_id > 0
    ? issue.issue_id : undefined
}

export function issueLabel(issue: Finding, index: number, live = true): string {
  const id = issueNumber(issue, index)
  if (id === undefined) return issue.title
  if (autoFixId(issue)) return `#${id} ${live ? '[auto-fix] ' : ''}${issue.title}`
  return (issue.issue_id === undefined ? `${id}. ` : `#${id} `) + issue.title
}
const two = (n: number): string => String(n).padStart(2, '0')

/** Local HH:MM:SS, optionally prefixed with the date for session listings. */
export function fmtTime(at: Date, withDate = false): string {
  if (Number.isNaN(at.getTime())) return UNKNOWN
  const date = withDate ? `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ` : ''
  return `${date}${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`
}

export const watchLabel = (on: boolean): string => on ? 'Watch: On' : 'Watch: Off'
export const statusLineLabel = (on: boolean): string => on ? 'Status line: On' : 'Status line: Off'
export const CANCELLED = 'Cancelled — no changes made'

/** Status survives monochrome rendering. Purely decorative tones have no mark. */
export function statusIcon(tone: string): string {
  switch (tone) {
    case 'good': case 'success': case 'ok': case 'improved': return '✓'
    case 'warn': case 'warning': case 'inconclusive': return '!'
    case 'danger': case 'error': case 'bad': case 'regressed': return '×'
    case 'pending': return '⏳'
    case 'unknown': case 'unavailable': case 'muted': return UNKNOWN
    default: return ''
  }
}

const nextSteps = {
  sessions: '/obs pane --session <id>',
  label: '/obs dashboard',
  analyze: '/obs analyze --new <question>',
  issues: '/obs issue_export',
  timeline: '/obs step <number>',
  view: '/obs view <id>',
  issue_export: '/obs dashboard',
}

/** For successful human-readable responses only. Never append to data or copied answers. */
export function nextCue(topic: keyof typeof nextSteps): string {
  return 'Next: ' + nextSteps[topic]
}

/** A measured total requires every component; an absent component is never zero. */
export function sumMeasured(values: readonly (number | null | undefined)[]): number | null {
  if (!values.length || values.some(value => typeof value !== 'number' || !Number.isFinite(value))) return null
  return (values as readonly number[]).reduce((sum, value) => sum + value, 0)
}

/** A duration: `3.1s`, `46s`, `4m05s`, `1h02m`; `—` for null or not finite. */
export function fmtSecs(s: number | null | undefined): string {
  if (typeof s !== 'number' || !Number.isFinite(s) || s < 0) return UNKNOWN
  if (s < 9.95) return `${s.toFixed(1)}s`
  // Round the whole duration first so 59.5 carries into `1m00s`, never `0m60s`.
  const t = Math.round(s)
  if (t < 60) return `${t}s`
  const minutes = Math.floor(t / 60)
  if (minutes < 60) return `${minutes}m${two(t % 60)}s`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h${two(minutes % 60)}m`
  return `${Math.floor(hours / 24)}d${two(hours % 24)}h`
}

/** An integer with thousands separators: `1,234,567`; `—` when not finite. */
export function fmtInt(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return UNKNOWN
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function quantity(n: number | null, unit: string, plural = unit + 's'): string {
  return `${fmtInt(n)} ${n === 1 ? unit : plural}`
}

/** Non-negative integer step indices, deduplicated in original order. */
export function uniqueSteps(steps: readonly (number | null | undefined)[]): number[] {
  const seen = new Set<number>()
  const out: number[] = []
  for (const step of steps) {
    if (typeof step === 'number' && Number.isSafeInteger(step) && step >= 0 && !seen.has(step)) {
      seen.add(step)
      out.push(step)
    }
  }
  return out
}

/** A short step list for issue and pattern rows. */
export function stepsText(steps: readonly (number | null)[], language?: 'en' | 'zh-CN'): string {
  const list = steps.every(step => typeof step === 'number' && Number.isSafeInteger(step) && step >= 0)
    ? uniqueSteps(steps) : steps
  if (list.length === 0) return ''
  const shown = list.slice(0, 6).map(fmtInt).join(', ')
  const more = list.length - 6
  if (language === 'zh-CN') return `步骤 ${shown}${more > 0 ? ` +${more}` : ''}`
  return `${list.length === 1 ? 'step' : 'steps'} ${shown}${more > 0 ? ` +${more}` : ''}`
}

/** A count in at most four characters: `999`, `1.2k`, `12k`, `3.4M`, `2.5G`; `—` when not finite. */
export function fmtCompact(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return UNKNOWN
  const sign = n < 0 ? '-' : ''
  let v = Math.abs(n)
  if (v < 999.5) return sign + fmtInt(v)
  let unit = 0
  const units = ['', 'k', 'M', 'G', 'T']
  while (v >= 999.5 && unit < units.length - 1) {
    v /= 1000
    unit++
  }
  const s = v.toFixed(v < 9.95 ? 1 : 0).replace(/\.0$/, '')
  return `${sign}${s}${units[unit]}`
}

/** A percentage already in 0–100: `12%`, or `12.3%` with `digits`; `—` for null or not finite. */
export function fmtPct(p: number | null | undefined, digits = 0): string {
  if (typeof p !== 'number' || !Number.isFinite(p)) return UNKNOWN
  if (digits === 0 && p > 0 && p < 1) return p < 0.05 ? '<0.1%' : `${p.toFixed(1)}%`
  return `${p.toFixed(digits)}%`
}

/** The first `n` characters of `s`, the last one an ellipsis when it was cut. */
export function clip(s: string, n: number): string {
  if (s.length <= n) return s
  if (n <= 0) return ''
  return `${s.slice(0, n - 1)}…`
}

/** Plain display text: keep Unicode, tabs and line breaks, without terminal commands. */
export function displayText(text: string): string {
  return text
    // OSC hyperlinks/titles, including a sequence cut short by a preview limit.
    .replace(/(?:\u001b\]|\u009d)[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)/g, '')
    // DCS, SOS, PM and APC string commands end at ST, rather than a printable byte.
    .replace(/(?:\u001b[PX^_]|[\u0090\u0098\u009e\u009f])[\s\S]*?(?:\u001b\\|\u009c|$)/g, '')
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*(?:[@-~]|$)/g, '')
    .replace(/\u001b[ -/]*[0-~]?/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
}
