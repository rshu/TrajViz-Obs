import { comparisonSummary } from '../../shared/comparison-summary.js'
import { costText } from '../../shared/statusline.js'
import { qualitySummary } from '../../shared/quality.js'
import { patternSections } from '../../shared/patterns.js'
import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent'
import { Key, isKeyRelease, isKeyRepeat, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from '@earendil-works/pi-tui'
import { autoFixId, fmtSecs as duration, fmtTime, issueLabel, statusIcon, watchLabel } from '../../hooks/lib/display.js'
import { timelineEntries, timelineNote } from '../../shared/timeline.js'
import type { EmptySnapshot, Snapshot } from './types.js'

export const TABS = ['Overview', 'Tools', 'Issues', 'Patterns', 'Agents', 'Context', 'Timeline'] as const
const TAB_KEYS = ['1', '2', '3', '4', '5', '6', '7'] as const

export type PaneState = {
  snapshot?: Snapshot | EmptySnapshot
  /** Zero based, in TABS order. */
  tab: number
  busy?: boolean
  refreshing?: boolean
  setup?: string
  error?: string
  commandError?: string
  watch: boolean
  /** Saved/imported selections refresh manually without changing the watch preference. */
  watchPaused?: boolean
  dashboardUrl?: string
  notice?: { message: string; tone: ThemeColor }
}

export type PaneActions = {
  refresh(): void
  dashboard(): void
  toggleWatch(): void
  close(): void
  changed(): void
  expand?(): void
  blur?(): void
  live?(): void
  copyUrl?(): void
  last?(): void
  selectTab?(tab: number): void
  step?(step: number): void
  view?(id: string): void
  inspect?(action: 'evidence' | 'ask' | 'fix', issue: Snapshot['issues'][number], step?: number): void
}

export const paneMargin = (height: number): number => height >= 16 ? 2 : 0

/** Paints a complete rectangle so Pi cannot show fragments of chat around a screen. */
export class FramedComponent implements Component {
  readonly capturesViewportInput = true
  constructor(
    private readonly child: Component,
    private readonly theme: Theme,
    private readonly rows: () => number,
    private readonly footer = 'Esc close',
    private readonly inset?: () => boolean,
  ) {}

  invalidate(): void { this.child.invalidate() }
  handleInput(data: string): void { this.child.handleInput?.(data) }

  render(columns: number): string[] {
    if (columns < 1) return []
    const width = Math.floor(columns)
    const requested = this.rows()
    const height = Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : 24)
    // Paint the margins too. Native small overlays otherwise leave clipped
    // chat text on either side, especially when the composer is wide.
    if (this.inset?.()) {
      const pad = paneMargin(height)
      const inner = Math.min(96, width)
      const left = Math.floor((width - inner) / 2)
      const blank = Array<string>(pad).fill(' '.repeat(width))
      return [...blank, ...this.frame(inner, height - 2 * pad).map(line =>
        ' '.repeat(left) + line + ' '.repeat(width - inner - left)), ...blank]
    }
    return this.frame(width, height)
  }

  private frame(width: number, height: number): string[] {
    const fit = (line: string, available: number): string => {
      const clipped = truncateToWidth(line, available, '…')
      return clipped + ' '.repeat(Math.max(0, available - visibleWidth(clipped)))
    }
    if (width < 6 || height < 3) {
      const lines = this.child.render(width)
      return Array.from({ length: height }, (_, i) => fit(i === height - 1 ? color(this.theme, 'muted', this.footer) : lines[i] ?? '', width))
    }
    const ascii = process.env.TERM === 'dumb'
    const edge = (value: string) => color(this.theme, 'border', value)
    const horizontal = ascii ? '-' : '─', vertical = ascii ? '|' : '│'
    const contentWidth = width - 4
    const content = this.child.render(contentWidth)
    const result = [edge(`${ascii ? '+' : '╭'}${horizontal.repeat(width - 2)}${ascii ? '+' : '╮'}`)]
    for (let i = 0; i < height - 2; i++) result.push(`${edge(vertical)} ${fit(content[i] ?? '', contentWidth)} ${edge(vertical)}`)
    const label = truncateToWidth(width >= visibleWidth(this.footer) + 4 ? ` ${this.footer} ` : this.footer, width - 2, '…')
    const remaining = width - 2 - visibleWidth(label)
    result.push(edge(ascii ? '+' : '╰') + edge(horizontal.repeat(Math.floor(remaining / 2))) + color(this.theme, 'muted', label) + edge(horizontal.repeat(Math.ceil(remaining / 2))) + edge(ascii ? '+' : '╯'))
    return result
  }
}

/** Never let transcript content inject terminal control sequences into Pi. */
export const safeText = (value: unknown): string => stripTerminalSequences(String(value ?? '')
  .replace(/(?:\u001b[PX^_]|[\u0090\u0098\u009e\u009f])[\s\S]*?(?:\u001b\\|\u009c|$)/g, ''))
  .replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const measured = (value: number | null | undefined): string => number(value) ? value.toLocaleString('en-US') : '—'
const compact = (value: number | null | undefined): string => {
  if (!number(value)) return '—'
  if (Math.abs(value) < 999.5) return String(Math.round(value))
  let v = value
  let unit = -1
  const units = ['k', 'M', 'G', 'T']
  while (Math.abs(v) >= 999.5 && unit < units.length - 1) { v /= 1000; unit++ }
  return `${v.toFixed(Math.abs(v) < 9.95 ? 1 : 0).replace(/\.0$/, '')}${units[unit]}`
}
const pct = (value: number | null | undefined): string => number(value) ? `${value.toFixed(value > 0 && value < 10 ? 1 : 0)}%` : '—'
export const quantity = (value: number | null, unit: string, plural = unit + 's') => `${compact(value)} ${value === 1 ? unit : plural}`
const failures = (failed: number | null, unknown = 0): string => unknown > 0
  ? `${quantity(failed, 'observed failure')} · ${quantity(unknown, 'unknown outcome')}`
  : `${compact(failed)} failed`
const unavailable = (snap: Snapshot, key: string): boolean => snap.availability?.[key]?.status === 'unavailable'
const color = (theme: Theme, name: ThemeColor, value: string): string => process.env.NO_COLOR !== undefined || process.env.TERM === 'dumb' ? value : theme.fg(name, value)
const tone = (status: string): ThemeColor => /^(error|bad|critical|failed)$/i.test(status) ? 'error'
  : /^(warn|warning|partial)$/i.test(status) ? 'warning'
    : /^(ok|good|success)$/i.test(status) ? 'success' : 'muted'

/** Bin maxima retain short spikes; missing observations remain visible gaps. */
export function sparkline(values: readonly (number | null | undefined)[], columns: number, scale?: number | null): string {
  if (!values.length) return 'No samples'
  const count = Math.max(1, Math.min(values.length, Math.floor(columns), 80))
  const bins = Array.from({ length: count }, (_, i) => {
    const observed = values.slice(Math.floor(i * values.length / count), Math.floor((i + 1) * values.length / count)).filter(number)
    return observed.length ? Math.max(0, ...observed) : null
  })
  const maximum = scale === undefined ? Math.max(0, ...bins.filter(number)) : scale
  if (maximum === null || maximum < 0) return 'Scale unavailable'
  const ascii = process.env.TERM === 'dumb'
  const blocks = ascii ? '_.,:;oO#' : '▁▂▃▄▅▆▇█'
  return bins.map(value => value === null ? '—' : blocks[maximum ? Math.min(7, Math.floor(value / maximum * 7)) : 0]).join('')
}

class Lines {
  readonly lines: string[] = []
  constructor(readonly width: number, readonly theme: Theme) {}
  add(value: unknown, name: ThemeColor = 'text'): void {
    for (const line of wrapTextWithAnsi(safeText(value), this.width)) this.lines.push(color(this.theme, name, truncateToWidth(line, this.width, '…')))
  }
  clip(value: unknown, name: ThemeColor = 'text'): void {
    this.lines.push(color(this.theme, name, truncateToWidth(safeText(value).replace(/\n/g, ' '), this.width, '…')))
  }
  heading(value: string): void {
    if (this.lines.length && this.lines[this.lines.length - 1] !== '') this.lines.push('')
    this.add(value, 'accent')
  }
}

/** Style the read-only proposal and approval alike. Strip terminal controls before adding color. */
export function fixPreviewLines(message: string, width: number, theme: Theme): string[] {
  if (width < 1) return []
  const out = new Lines(width, theme)
  for (const line of safeText(message).split('\n')) {
    if (!line.startsWith('+ - ')) {
      out.add(line, line.startsWith('⚠') ? 'warning' : 'text')
    } else if (width < 10 || process.env.TERM === 'dumb') out.add(line, 'success')
    else {
      out.add('╭' + '─'.repeat(width - 2) + '╮', 'success')
      for (const row of wrapTextWithAnsi(line, width - 4)) {
        const text = truncateToWidth(row, width - 4, '…')
        out.add('│ ' + text + ' '.repeat(width - 4 - visibleWidth(text)) + ' │', 'success')
      }
      out.add('╰' + '─'.repeat(width - 2) + '╯', 'success')
    }
  }
  return out.lines
}

function metrics(snap: Snapshot, out: Lines, compactMode = false): void {
  const { current_pct, peak_pct } = snap.context
  const ctxPct = number(current_pct) ? current_pct : number(peak_pct) ? peak_pct : null
  const ctxTone: ThemeColor = ctxPct !== null && ctxPct > 85 ? 'error' : ctxPct !== null && ctxPct > 70 ? 'warning' : 'text'
  const toolTone: ThemeColor = snap.tools.failed
    ? (snap.tools.success_rate !== null && snap.tools.success_rate < 70 ? 'error' : 'warning')
    : 'text'
  const pairs: [string, string, ThemeColor][] = [
    ['Steps', compact(snap.counts.assistant_steps), 'text'], ['Tools', compact(snap.tools.calls), toolTone],
    ['Tokens', compact(snap.tokens.total), 'text'], ['Elapsed', duration(snap.timing.wall_clock_s), 'text'],
    ['Agents', compact(snap.counts.agents), 'text'],
    !number(current_pct) && number(peak_pct) ? ['Peak ctx', pct(peak_pct), ctxTone] : ['Context', pct(current_pct), ctxTone],
  ]
  if (number(snap.engine_usage?.cost?.usd)) pairs.push(['Cost', costText(snap.engine_usage.cost), 'text'])
  const cell = out.width >= 76 ? 4 : out.width >= 40 ? 3 : out.width >= 25 ? 2 : 1
  const cellWidth = Math.max(1, Math.floor((out.width - (cell - 1) * 2) / cell))
  for (let i = 0; i < pairs.length; i += cell) {
    const row = pairs.slice(i, i + cell).map(([label, value, shade]) => {
      const plain = truncateToWidth(`${label} ${value}`, cellWidth, '…')
      const pad = ' '.repeat(Math.max(0, cellWidth - visibleWidth(plain)))
      if (shade === 'text' || !plain.startsWith(label + ' ')) return color(out.theme, shade, plain) + pad
      return color(out.theme, 'muted', label) + ' ' + color(out.theme, shade, plain.slice(label.length + 1)) + pad
    }).join('  ')
    out.lines.push(row.trimEnd())
  }
  const success = compactMode || !snap.health.some(row => /^tool[ _]success$/i.test(row.metric))
    ? ' · Tool success ' + pct(snap.tools.success_rate) : ''
  const detail = `${quantity(snap.counts.prompts, 'prompt')} · ${quantity(snap.counts.compactions, 'compaction')}${success} · p95 ${duration(snap.timing.p95_step_s)}`
  if (compactMode) out.clip(detail, 'muted'); else out.add(detail, 'muted')
}

function quality(snap: Snapshot, out: Lines, canView = false): void {
  const note = qualitySummary(snap)
  if (note) out.add(note + (canView ? ' · v Details' : ''), 'warning')
}

function trends(snap: Snapshot, out: Lines): void {
  const totals = snap.series.tokens.steps.map((_, i) => {
    const values = [snap.series.tokens.fresh[i], snap.series.tokens.cache_read[i], snap.series.tokens.cache_write[i], snap.series.tokens.output[i]]
    return values.every(number) ? values.reduce((sum, value) => sum + value, 0) : null
  })
  out.heading('Trends · earlier → later')
  for (const [label, values, shade] of [
    ['Tokens/step', totals, 'success'], ['Step time', snap.series.durations.seconds, 'warning'], ['Context', snap.series.context.occupancy, 'accent'],
  ] as const) {
    const observed = values.filter(number)
    const scale = label === 'Context' ? snap.context.window : undefined
    const maximum = observed.length ? ` max ${label === 'Step time' ? duration(Math.max(...observed)) : compact(Math.max(...observed))}` : ''
    if (out.width >= 36) {
      const prefix = label.padEnd(12)
      const width = Math.max(1, out.width - visibleWidth(prefix) - visibleWidth(maximum))
      out.lines.push(color(out.theme, 'muted', prefix) + color(out.theme, shade, sparkline(values, width, scale)) + color(out.theme, 'muted', maximum))
    } else {
      out.clip(`${label}${maximum}`, 'muted')
      out.clip(sparkline(values, out.width, scale), shade)
    }
  }
}

function overview(snap: Snapshot, out: Lines, compactMode: boolean, live = true, canView = false): void {
  if (snap.auto_fix_comparison) {
    const { status } = snap.auto_fix_comparison
    const summary = comparisonSummary(snap.auto_fix_comparison)
    const [title, ...details] = summary.split('\n')
    out.add(title, status === 'improved' ? 'success' : status === 'regressed' ? 'error' : status === 'inconclusive' ? 'warning' : 'accent')
    if (!compactMode) for (const line of details) out.add(line)
  }
  const top = snap.issues[0]
  if (!compactMode) {
    out.heading('Top issues')
    if (top) {
      const isErr = top.kind === 'error'
      out.add((isErr ? '× ' : '! ') + issueLabel(top, 0, live), isErr ? 'error' : 'warning')
      if (top.suggestion || top.why) out.add('Next: ' + (top.suggestion || top.why))
      const totalIssues = snap.counts.issues ?? snap.issues.length
      out.clip(quantity(totalIssues, 'issue') + ' · 3 All' + (top.steps.length ? ' · e Evidence' : '') + ' · i Ask AI' + (live && autoFixId(top) ? ' · a Preview fix' : ''), 'accent')
    } else out.add(unavailable(snap, 'issues') ? 'Issues unavailable. Evidence was not recorded.' : 'No observed issues.', 'muted')
    out.lines.push('')
  }
  metrics(snap, out, compactMode)
  if (!compactMode && snap.health.length) {
    out.heading('Health')
    for (const row of snap.health) {
      const metric = row.metric.replaceAll('_', ' ').toLowerCase()
      // An incomplete success rate must not hide failures we did observe.
      if (metric === 'errors' && snap.tools.unknown && number(snap.tools.failed)) {
        out.clip(snap.tools.failed ? '× ' + quantity(snap.tools.failed, 'observed failure') : '— No failures observed',
          snap.tools.failed ? 'error' : 'muted')
        continue
      }
      const label = metric.charAt(0).toUpperCase() + metric.slice(1)
      const shade = !row.label || ['?', 'N/A', '—'].includes(row.label) ? 'muted' : tone(row.status)
      out.clip(`${statusIcon(shade)} ${label}: ${shade === 'muted' ? '—' : row.label}`, shade)
    }
  }
  quality(snap, out, !compactMode && canView)
  if (compactMode) {
    if (top) out.clip((top.kind === 'error' ? '× ' : '! ') + top.title, top.kind === 'error' ? 'error' : 'warning')
    out.clip(quantity(snap.counts.issues ?? snap.issues.length, 'issue') + ' · /obs pane', 'muted')
  }
  if (!compactMode) {
    trends(snap, out)
    const phase = snap.phases.reduce<Snapshot['phases'][number] | undefined>((a, b) => !a || b.end >= a.end ? b : a, undefined)
    if (phase) out.add(`Latest phase: ${phase.name}`, 'muted')
  }
}

/** The optional editor widget stays compact; detailed diagnostics live in the pane. */
export function renderOverview(snapshot: Snapshot | EmptySnapshot | undefined, width: number, theme: Theme): string[] {
  if (width <= 0) return []
  const out = new Lines(Math.floor(width), theme)
  out.clip('TrajViz · /obs pane · /obs dashboard', 'accent')
  if (!snapshot || snapshot.empty) {
    out.clip(snapshot?.empty ? snapshot.reason : 'Waiting for session activity.', 'muted')
    return out.lines
  }
  if (width < 30) {
    out.clip(`${quantity(snapshot.counts.assistant_steps, 'step')} · ${quantity(snapshot.tools.calls, 'tool')}`)
    out.clip(`${quantity(snapshot.tokens.total, 'token')} · ctx ${pct(snapshot.context.current_pct)}`)
    out.clip(`Elapsed ${duration(snapshot.timing.wall_clock_s)}`, 'muted')
    out.clip(`${quantity(snapshot.counts.issues ?? snapshot.issues.length, 'issue')} · /obs pane`, snapshot.issues.length ? 'warning' : 'muted')
    return out.lines
  }
  overview(snapshot, out, true)
  return out.lines
}

function tools(snap: Snapshot, out: Lines): void {
  out.heading('Tool calls')
  out.add(`${quantity(snap.tools.calls, 'call')} · Tool success ${pct(snap.tools.success_rate)} · ${failures(snap.tools.failed, snap.tools.unknown)}`)
  const maximum = Math.max(1, ...snap.tools.by_tool.map(row => row.calls))
  const barWidth = Math.max(1, Math.min(24, Math.floor(out.width / 3)))
  for (const row of snap.tools.by_tool) {
    const shade = row.errors ? 'error' : row.unknown || row.errors === null ? 'muted' : 'success'
    out.add(`${statusIcon(shade)} ${row.tool} · ${quantity(row.calls, 'call')}${row.errors || row.errors === null || row.unknown ? ` · ${failures(row.errors, row.unknown)}` : ''}`, shade)
    out.clip((process.env.TERM === 'dumb' ? '#' : '━').repeat(Math.max(row.calls > 0 ? 1 : 0, Math.round(row.calls / maximum * barWidth))), shade)
  }
  if (!snap.tools.by_tool.length) out.add('No tool calls recorded.', 'muted')
  out.heading('Files')
  if (unavailable(snap, 'file_interactions')) out.add('Unavailable: tool inputs were not recorded.', 'muted')
  else {
    if (snap.availability?.file_interactions?.status === 'partial') out.add('Partial evidence: counts reflect recorded activity.', 'warning')
    out.add(`${quantity(snap.files.unique, 'file')} · ${quantity(snap.files.reads, 'read')} · ${quantity(snap.files.writes, 'write')} · ${quantity(snap.files.searches, 'search', 'searches')}`)
    for (const file of snap.files.top) out.add(`${file.file}: ${quantity(file.reads, 'read')} · ${quantity(file.writes, 'write')}`, 'muted')
  }
  out.heading('Skills')
  for (const skill of snap.skills) out.add(`${skill.skill} · ${quantity(skill.calls, 'call')}`)
  if (!snap.skills.length) out.add(unavailable(snap, 'skill_calls') ? 'Unavailable: tool inputs were not recorded.' : 'No skill calls recorded.', 'muted')
}

function issues(snap: Snapshot, out: Lines, selected: number, citation: number, live: boolean, canStep = false): void {
  out.heading('Issues')
  if (!snap.issues.length) out.add(unavailable(snap, 'issues') ? 'Unavailable: required evidence was not recorded.' : 'No observed issues.', 'muted')
  const issue = snap.issues[selected]
  if (issue) {
    const step = issue.steps[citation]
    const fix = live && autoFixId(issue) ? ' · a Preview fix' : ''
    out.add('j/k Browse ' + (selected + 1) + '/' + snap.issues.length + fix +
      (step === undefined ? '' : ' · [/] Step ' + step + ' · e Inspect') + ' · i Ask AI', 'accent')

    const isErr = issue.kind === 'error'
    out.add((isErr ? '× ' : '! ') + issueLabel(issue, selected, live), isErr ? 'error' : 'warning')
    out.add(`Steps: ${issue.steps.join(', ') || '—'}`, 'accent')
    if (issue.evidence) out.add(issue.evidence, 'muted')
    if (issue.detail) out.add(issue.detail)
    if (issue.suggestion) out.add('Suggestion: ' + issue.suggestion, 'success')
    else if (issue.why) out.add(`Suggestion: ${issue.why}`, 'success')
  }
  if (snap.issues.length > 1) {
    out.heading('Other issues')
    for (let i = 0; i < snap.issues.length; i++) {
      if (i === selected) continue
      const row = snap.issues[i]!
      out.clip(`${row.kind === 'error' ? '×' : '!'} ${issueLabel(row, i, live)}`, row.kind === 'error' ? 'error' : 'muted')
    }
  }
  const omitted = (snap.counts.issues ?? snap.issues.length) - snap.issues.length
  if (omitted > 0) out.add(`${quantity(omitted, 'more issue')} · open Dashboard for the complete list.`, 'muted')
  out.heading('Bottlenecks')
  if (!snap.bottlenecks.length) out.add(unavailable(snap, 'bottlenecks') ? 'Unavailable: timing evidence is incomplete.' : 'No bottlenecks detected.', 'muted')
  else if (canStep) out.add('g Go to step', 'accent')
  for (const row of snap.bottlenecks) {
    out.add(`#${row.step} · ${duration(row.duration_s)} · ${row.title}`, 'warning')
    out.add(`${row.cause} · ${row.detail}`, 'muted')
  }
}

function patterns(snap: Snapshot, out: Lines, canInspect: boolean, canView = false): void {
  for (const section of patternSections(snap)) {
    out.heading(section.title)
    for (const line of section.lines) out.add(line)
    if (section.citations?.length) {
      const steps = section.citations
      out.add(`${steps.length === 1 ? 'Step' : 'Steps'} ${steps.join(', ')}${canInspect ? ' · g Go to step' : ''}`, 'accent')
      canInspect = false
    }
    if (canView && section.actions?.length) {
      const cues = section.actions.map(a => a.command === 'view hotspots' ? 'h Hotspots' : a.command === 'view data_quality' ? 'v Data quality' : a.label)
      out.add(cues.join(' · '), 'accent')
    }
  }
}

function agents(snap: Snapshot, out: Lines, canInspect = false, canView = false): void {
  out.heading('Agents')
  if (!snap.agents.length) out.add('No agent activity recorded.', 'muted')
  for (const agent of snap.agents) {
    out.heading(`${agent.label}${agent.type ? ` (${agent.type})` : ''}`)
    out.add(`${quantity(agent.steps, 'step')} · ${quantity(agent.tokens, 'token')} · ${quantity(agent.tool_calls, 'tool')} · ${duration(agent.duration_s)}`)
    const failed = agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors
    if (failed !== 0 || agent.unknown_outcomes) {
      const shade = failed ? 'error' : 'muted'
      out.add(statusIcon(shade) + ' ' + failures(failed, agent.unknown_outcomes), shade)
    }
    if (number(agent.spawned_by_step)) out.add(`Spawned at step #${agent.spawned_by_step}${canInspect ? ' · g Go to step' : ''}`, 'accent')
    if (agent.description) out.add(agent.description, 'muted')
  }
  if (snap.swimlane.lanes.length) {
    out.heading('Activity by step')
    const width = Math.max(1, Math.min(out.width, 70))
    for (const lane of snap.swimlane.lanes) {
      out.clip(lane.label, 'muted')
      const count = Math.max(1, snap.swimlane.total_steps)
      const bars = Array.from({ length: width }, (_, i) => lane.segments.some(segment => segment.start < (i + 1) / width * count && segment.end >= i / width * count) ? process.env.TERM === 'dumb' ? '#' : '━' : '·').join('')
      out.clip(bars, 'accent')
    }
    out.add(canView ? 's Agent swimlane · open Dashboard for the full workflow.' : 'Recorded step activity; open Dashboard for the full workflow.', canView ? 'accent' : 'muted')
  }
}

function context(snap: Snapshot, out: Lines): void {
  out.heading('Context window')
  out.add(`Current ${pct(snap.context.current_pct)} · peak ${pct(snap.context.peak_pct)}`)
  const { current_occupancy, peak_occupancy, window } = snap.context
  const showPeak = !number(current_occupancy) && number(peak_occupancy) && number(window)
  out.add(`${showPeak ? 'Peak ' + measured(peak_occupancy) : measured(current_occupancy)} of ${measured(window)} tokens`)
  out.add(`Window source: ${snap.context.window_source}`, 'muted')
  if (snap.context.window_note) out.add(snap.context.window_note, 'muted')
  out.add(`${quantity(snap.context.compaction_count, 'compaction')} · largest drop ${compact(snap.context.largest_drop)}`)
  out.clip(sparkline(snap.series.context.occupancy, out.width, snap.context.window), 'accent')
  if (snap.series.context.compactions.length) out.add(`Compactions at turns: ${snap.series.context.compactions.join(', ')}`, 'warning')
  out.heading('Token use')
  for (const [key, value] of Object.entries(snap.tokens)) out.add(`${key.replaceAll('_', ' ')}: ${measured(value)}`)
  quality(snap, out)
}

function timeline(snap: Snapshot, out: Lines, errorsOnly: boolean): void {
  out.heading(errorsOnly ? 'Errors only' : 'Recent steps')
  out.add((errorsOnly ? 'e Show all' : 'e Errors only') + ' · g Go to step · d Full workflow', 'accent')
  const rows = timelineEntries(snap, errorsOnly, out.width)
  if (!rows.length) out.add(errorsOnly ? 'No recorded errors in these steps.' : 'No timeline steps yet.', 'muted')
  const note = timelineNote(snap, errorsOnly)
  if (note) out.add(note, 'muted')
  for (const row of rows) {
    if (row.earlier) out.add('Earlier findings', 'muted')
    if (row.divider) out.add(row.divider, 'accent')
    out.add(row.header, row.failed ? 'error' : row.unknown ? 'muted' : 'text')
    if (row.preview) out.clip('  ' + row.preview, 'muted')
  }
}

/** A Pi-owned custom screen/overlay; never replaces Pi's terminal renderer. */
export class ObsPane implements Component {
  private offset = 0
  private bodyRows = 1
  private maxOffset = 0
  private localTab: number | undefined
  private lastTab = -1
  private issueIndex = 0
  private citation = 0
  private jump?: string
  private errorsOnly = false
  private controlsHidden = false
  expanded = false

  constructor(
    private readonly state: () => PaneState,
    private readonly actions: PaneActions,
    private readonly theme: Theme,
    private readonly options: { rows?: () => number } = {},
  ) {}

  invalidate(): void { /* Render from current state; no mutable frame cache. */ }

  private tab(): number {
    const value = this.localTab ?? this.state().tab
    return Number.isInteger(value) ? Math.max(0, Math.min(TABS.length - 1, value)) : 0
  }

  private select(tab: number): void {
    if (this.actions.selectTab) this.actions.selectTab(tab)
    else this.localTab = tab
    this.offset = 0
    this.issueIndex = 0
    this.citation = 0
    this.actions.changed()
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return
    if (this.jump !== undefined) {
      if (matchesKey(data, Key.escape)) this.jump = undefined
      else if (matchesKey(data, Key.backspace)) this.jump = this.jump.slice(0, -1)
      else if (matchesKey(data, Key.enter) && this.jump && !this.state().busy) {
        const step = Number(this.jump)
        this.jump = undefined
        this.actions.step?.(step)
      } else if (/^\d$/.test(data) && this.jump.length < 9) this.jump += data
      this.actions.changed()
      return
    }
    if (this.tab() === 6 && matchesKey(data, 'e')) {
      this.errorsOnly = !this.errorsOnly
      this.offset = 0
      this.actions.changed()
      return
    }
    if ((this.tab() === 2 || this.tab() === 3 || this.tab() === 4 || this.tab() === 6) && matchesKey(data, 'g') && this.actions.step) {
      this.jump = ''
      this.actions.changed()
      return
    }
    const stateNow = this.state()
    if (!stateNow.busy && this.actions.view && stateNow.snapshot && !stateNow.snapshot.empty) {
      const currentTab = this.tab()
      if (matchesKey(data, 'v') && (currentTab === 0 && Boolean(qualitySummary(stateNow.snapshot)) || currentTab === 3)) {
        this.actions.view('data_quality')
        return
      }
      if (matchesKey(data, 'h') && currentTab === 3 && stateNow.snapshot.availability?.hotspots?.status !== 'unavailable') {
        this.actions.view('hotspots')
        return
      }
      if (matchesKey(data, 's') && currentTab === 4) {
        this.actions.view('agent_swimlane')
        return
      }
    }
    for (const [i, key] of TAB_KEYS.entries()) if (matchesKey(data, key)) { this.select(i); return }
    if (matchesKey(data, Key.escape) && this.actions.blur) return this.actions.blur()
    if (matchesKey(data, Key.escape) || matchesKey(data, 'x') || matchesKey(data, 'q')) { this.actions.close(); return }
    if (matchesKey(data, 'f')) { this.expanded = !this.expanded; this.actions.expand?.(); this.actions.changed(); return }
    if (matchesKey(data, 'z')) { this.controlsHidden = !this.controlsHidden; this.actions.changed(); return }
    if (matchesKey(data, '0') && this.state().watchPaused && !this.state().busy) return this.actions.live?.()
    if (matchesKey(data, 'c') && this.state().dashboardUrl && !isKeyRepeat(data)) return this.actions.copyUrl?.()
    if (matchesKey(data, Key.left) || matchesKey(data, Key.shift('tab'))) { this.select((this.tab() + TABS.length - 1) % TABS.length); return }
    if (matchesKey(data, Key.right) || matchesKey(data, Key.tab)) { this.select((this.tab() + 1) % TABS.length); return }
    if (matchesKey(data, 'r')) { if (!this.state().busy && !this.state().refreshing) this.actions.refresh(); return }
    if (matchesKey(data, 'l')) { if (!this.state().busy && !isKeyRepeat(data)) this.actions.last?.(); return }
    if (matchesKey(data, 'd')) { this.actions.dashboard(); return }
    if (matchesKey(data, 'w')) { this.actions.toggleWatch(); return }
    const state = this.state()
    const items = state.snapshot && !state.snapshot.empty ? state.snapshot.issues : []
    const active = items[this.tab() === 0 ? 0 : this.issueIndex]
    if (active && (this.tab() === 0 || this.tab() === 2)) {
      if (this.tab() === 2 && items.length > 1 && (matchesKey(data, 'j') || matchesKey(data, 'k'))) {
        this.issueIndex = (this.issueIndex + (matchesKey(data, 'j') ? 1 : -1) + items.length) % items.length
        this.citation = this.offset = 0
        this.actions.changed()
        return
      }
      if (this.tab() === 2 && active.steps.length && (data === '[' || data === ']')) {
        this.citation = (this.citation + (data === ']' ? 1 : -1) + active.steps.length) % active.steps.length
        this.offset = 0
        this.actions.changed()
        return
      }
      if (!state.busy) {
        const step = this.tab() === 0 ? active.steps[0] : active.steps[this.citation]
        if (matchesKey(data, 'e') && step !== undefined) return this.actions.inspect?.('evidence', active, step)
        if (matchesKey(data, 'i')) return this.actions.inspect?.('ask', active, step)
        if (matchesKey(data, 'a') && !state.watchPaused && autoFixId(active)) return this.actions.inspect?.('fix', active)
      }
    }
    const previous = this.offset
    if (matchesKey(data, Key.down) || matchesKey(data, 'j')) this.offset++
    else if (matchesKey(data, Key.up) || matchesKey(data, 'k')) this.offset--
    else if (matchesKey(data, Key.pageDown)) this.offset += this.bodyRows
    else if (matchesKey(data, Key.pageUp)) this.offset -= this.bodyRows
    else if (matchesKey(data, Key.home)) this.offset = 0
    else if (matchesKey(data, Key.end)) this.offset = this.maxOffset
    this.offset = Math.max(0, Math.min(this.maxOffset, this.offset))
    if (previous !== this.offset) this.actions.changed()
  }

  render(columns: number): string[] {
    if (columns < 1) return []
    const width = Math.floor(columns)
    const state = this.state()
    const tab = this.tab()
    if (tab !== this.lastTab) { this.offset = 0; this.lastTab = tab }
    const header = new Lines(width, this.theme)
    const watch = state.watch && state.watchPaused ? 'Watch: Paused' : watchLabel(state.watch)
    const title = '▸ ' + (tab + 1) + ' ' + TABS[tab]
    const full = this.expanded ? 'f Restore' : 'f Expand'
    if (this.controlsHidden) {
      header.clip(title + ' · z Show controls · ' + full + ' · x Close', 'accent')
    } else {
      const tabs = TABS.map((name, i) => color(this.theme, i === tab ? 'accent' : 'muted', i === tab ? title : (i + 1) + ' ' + name)).join('  ')
      if (visibleWidth(tabs) <= width) header.lines.push(tabs)
      else if (width < 48) header.clip(title + ' · 1–7 Tabs · ' + (this.expanded ? 'f Less' : 'f Full') + ' · z Hide', 'accent')
      else header.clip(title + ' · 1–7 Tabs · ' + full + ' · z Focus', 'accent')
      const controls = visibleWidth(tabs) <= width ? ' · ' + full + ' · z Focus' : ''
      if (width < 48) header.clip('r Sync · w ' + (state.watch ? (state.watchPaused ? 'Paused' : 'On') : 'Off') + ' · d Web · x Close', 'muted')
      else header.clip('r Refresh · w ' + watch + ' · d Dashboard' + controls + ' · x Close', 'muted')
    }
    if (state.watchPaused) header.clip('0 Live · Saved session · ' + (state.snapshot && !state.snapshot.empty ? state.snapshot.transcript.session_id : ''), 'accent')
    if (this.jump !== undefined) header.clip('Step ' + this.jump + '_ · Enter inspect · Esc cancel', 'accent')
    if (state.notice) {
      if (state.notice.tone === 'error') header.add(state.notice.message, 'error')
      else header.clip(state.notice.message, state.notice.tone)
    }
    if (state.setup || state.busy || state.refreshing) header.add('⏳ ' + (state.setup || (state.refreshing && !state.busy ? 'Refreshing session…' : 'Analyzing session…')), 'accent')
    if (state.dashboardUrl) header.add(`Dashboard: ${state.dashboardUrl} · c Copy URL`, 'accent')
    const body = new Lines(width, this.theme)
    if (state.error) {
      body.add(`× Unable to refresh: ${state.error}`, 'error')
      body.add(state.snapshot ? 'Showing the last snapshot. Press r to retry.' : 'Press r to retry, or x to close.', 'muted')
    } else if (state.commandError) {
      body.add(`× Command failed: ${state.commandError}`, 'error')
    }
    const snap = state.snapshot
    if (!snap || snap.empty) {
      if (state.setup) body.add('You can close this pane while setup continues.', 'muted')
      else if (!state.busy && !state.error) body.add(snap?.empty ? snap.reason : 'No snapshot yet. Press r, or start a turn.', 'muted')
    }
    else {
      if (tab === 0) overview(snap, body, false, !state.watchPaused, !!this.actions.view)
      else if (tab === 1) tools(snap, body)
      else if (tab === 2) {
        if (!snap.issues[this.issueIndex]) this.issueIndex = 0
        if (snap.issues[this.issueIndex]?.steps[this.citation] === undefined) this.citation = 0
        issues(snap, body, this.issueIndex, this.citation, !state.watchPaused, !!this.actions.step)
      }
      else if (tab === 3) patterns(snap, body, !!this.actions.step, !!this.actions.view)
      else if (tab === 4) agents(snap, body, !!this.actions.step, !!this.actions.view)
      else if (tab === 5) context(snap, body)
      else timeline(snap, body, this.errorsOnly)
      if (snap.trajviz.warnings.length) {
        body.heading('Capture notes')
        for (const warning of snap.trajviz.warnings) body.add(warning, 'warning')
      }
    }
    const requested = this.options.rows?.() ?? Math.max(12, (process.stdout.rows || 28) - 4)
    const rows = Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : 24)
    // A very short terminal still gets a close hint and at least one body line.
    if (rows === 1) return [color(this.theme, 'muted', truncateToWidth('TrajViz · x close', width, '…'))]
    if (rows === 2) return [body.lines[0] ?? header.lines[0]!, color(this.theme, 'muted', truncateToWidth('x close', width, '…'))]
    if (header.lines.length > rows - 2) header.lines.splice(rows - 2)
    this.bodyRows = Math.max(1, rows - header.lines.length - 1)
    this.maxOffset = Math.max(0, body.lines.length - this.bodyRows)
    this.offset = Math.max(0, Math.min(this.maxOffset, this.offset))
    const page = body.lines.slice(this.offset, this.offset + this.bodyRows)
    const stamp = snap && !snap.empty ? fmtTime(new Date(snap.generated_at)) : ''
    const last = this.actions.last ? 'l Last result · ' : ''
    const range = this.maxOffset ? `↑/↓ ${this.offset + 1}–${Math.min(body.lines.length, this.offset + this.bodyRows)}/${body.lines.length}` : ''
    const updated = stamp ? `Updated ${stamp}` : ''
    const footer = last + ([range, updated].filter(Boolean).join(' · ') || 'Esc prompt')
    return [...header.lines, ...page, color(this.theme, 'muted', truncateToWidth(footer, width, '…'))].map(line => truncateToWidth(line, width, '…'))
  }
}
