import { localizedIssue, tr, uiText, type Language } from '../../shared/language.js'
import { comparisonSummary } from '../../shared/comparison-summary.js'
import { costText } from '../../shared/statusline.js'
import { qualitySummary } from '../../shared/quality.js'
import { patternSections } from '../../shared/patterns.js'
import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent'
import { Key, isKeyRelease, isKeyRepeat, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from '@earendil-works/pi-tui'
import { autoFixId, issueCursorKeys, fmtCompact as compact, fmtSecs as duration, fmtTime, issueLabel, statusIcon, uniqueSteps, watchLabel } from '../../hooks/lib/display.js'
import { timelineEntries, timelineNote } from '../../shared/timeline.js'
import { activityDirection, activityRows, contextTone, failureBadge, findingSignal, horizontalRule, lineGaugeParts, panePercent as pct,
  PANE_TABS as TABS, paneTabs, priorityIndex, scrollbarColumn, sectionRule, sectionRuleParts, sessionReadings, shortcutRows } from '../../shared/tui-widgets.js'
import type { EmptySnapshot, Snapshot } from './types.js'

export { TABS }
const TAB_KEYS = ['1', '2', '3', '4', '5', '6', '7'] as const

export type PaneState = {
  language?: Language
  snapshot?: Snapshot | EmptySnapshot
  /** Zero based, in TABS order. */
  tab: number
  busy?: boolean
  loading?: 'session' | 'dashboard'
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
  cancel?(): void
  last?(): void
  hasLast?(): boolean
  selectTab?(tab: number): void
  step?(step: number, steps?: number[]): void
  view?(id: string): void
  inspect?(action: 'evidence' | 'ask' | 'fix', issue: Snapshot['issues'][number], step?: number): void
}

export const paneMargin = (height: number): number => height >= 28 ? 2 : height >= 16 ? 1 : 0

/** Paints a complete rectangle so Pi cannot show fragments of chat around a screen. */
export class FramedComponent implements Component {
  readonly capturesViewportInput = true
  constructor(
    private readonly child: Component,
    private readonly theme: Theme,
    private readonly rows: () => number,
    private readonly footer: string | (() => string) = 'Esc close',
    private readonly inset?: () => boolean,
    private readonly title?: () => string,
    private readonly borderTone: ThemeColor = 'borderMuted',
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
    const ascii = process.env.TERM === 'dumb'
    const ell = ascii ? '~' : '…'
    const footer = typeof this.footer === 'function' ? this.footer() : this.footer
    const fit = (line: string, available: number): string => {
      const clipped = truncateToWidth(line, available, ell)
      return clipped + ' '.repeat(Math.max(0, available - visibleWidth(clipped)))
    }
    if (width < 6 || height < 3) {
      const lines = this.child.render(width)
      return Array.from({ length: height }, (_, i) => fit(i === height - 1 ? color(this.theme, 'muted', footer) : lines[i] ?? '', width))
    }
    const edge = (value: string) => color(this.theme, this.borderTone, value)
    const horizontal = ascii ? '-' : '─', vertical = ascii ? '|' : '│'
    const contentWidth = width - 4
    const content = this.child.render(contentWidth)
    const heading = safeText(this.title?.() ?? '').replace(/\n/g, ' ').trim()
    let topBorder: string
    if (heading && width >= 18) {
      const topLabel = ` ${truncateToWidth(heading, width - 8, ell)} `
      const rem = Math.max(0, width - 4 - visibleWidth(topLabel))
      topBorder = edge(`${ascii ? '+' : '╭'}${horizontal.repeat(2)}`) + color(this.theme, this.borderTone === 'warning' ? 'warning' : 'accent', topLabel) + edge(`${horizontal.repeat(rem)}${ascii ? '+' : '╮'}`)
    } else {
      topBorder = edge(`${ascii ? '+' : '╭'}${horizontal.repeat(width - 2)}${ascii ? '+' : '╮'}`)
    }
    const result = [topBorder]
    for (let i = 0; i < height - 2; i++) result.push(`${edge(vertical)} ${fit(content[i] ?? '', contentWidth)} ${edge(vertical)}`)
    const label = truncateToWidth(width >= visibleWidth(footer) + 4 ? ` ${footer} ` : footer, width - 2, ell)
    const remaining = width - 2 - visibleWidth(label)
    result.push(edge(ascii ? '+' : '╰') + edge(horizontal.repeat(Math.floor(remaining / 2))) + color(this.theme, 'muted', label) + edge(horizontal.repeat(Math.ceil(remaining / 2))) + edge(ascii ? '+' : '╯'))
    return result
  }
}

/** Never let transcript content inject terminal control sequences into Pi. */
export const safeText = (value: unknown): string => stripTerminalSequences(String(value ?? '')
  .replace(/(?:\u001b[PX^_]|[\u0090\u0098\u009e\u009f])[\s\S]*?(?:\u001b\\|\u009c|$)/g, ''))
  .replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
/** Sanitize untrusted text for a single rendered terminal line (no control sequences or newlines). */
const inlineText = (value: unknown): string => safeText(value).replace(/\n/g, ' ')
const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const measured = (value: number | null | undefined): string => number(value) ? value.toLocaleString('en-US') : '—'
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
export function sparkline(values: readonly (number | null | undefined)[], columns: number, scale?: number | null, language?: Language): string {
  if (!values.length) return tr(language, 'No samples')
  const count = Math.max(1, Math.min(values.length, Math.floor(columns), 80))
  const bins = Array.from({ length: count }, (_, i) => {
    const observed = values.slice(Math.floor(i * values.length / count), Math.floor((i + 1) * values.length / count)).filter(number)
    return observed.length ? Math.max(0, ...observed) : null
  })
  const maximum = scale === undefined ? Math.max(0, ...bins.filter(number)) : scale
  if (maximum === null || maximum < 0) return tr(language, 'Scale unavailable')
  const ascii = process.env.TERM === 'dumb'
  const blocks = ascii ? '_.,:;oO#' : '▁▂▃▄▅▆▇█'
  return bins.map(value => value === null ? '—' : blocks[maximum ? Math.min(7, Math.floor(value / maximum * 7)) : 0]).join('')
}

class Lines {
  readonly lines: string[] = []
  constructor(readonly width: number, readonly theme: Theme, readonly tight = false, readonly language?: Language) {}
  t(label: string): string { return tr(this.language, label) }
  add(value: unknown, name: ThemeColor = 'text'): void {
    const ell = process.env.TERM === 'dumb' ? '~' : '…'
    for (const line of wrapTextWithAnsi(safeText(value), this.width)) this.lines.push(color(this.theme, name, truncateToWidth(line, this.width, ell)))
  }
  clip(value: unknown, name: ThemeColor = 'text'): void {
    const ell = process.env.TERM === 'dumb' ? '~' : '…'
    this.lines.push(color(this.theme, name, truncateToWidth(safeText(value).replace(/\n/g, ' '), this.width, ell)))
  }
  heading(value: string, badge = '', badgeTone: ThemeColor = 'muted'): void {
    if (!this.tight && this.lines.length && this.lines[this.lines.length - 1] !== '') this.lines.push('')
    const ascii = process.env.TERM === 'dumb'
    const cleanVal = inlineText(this.t(value))
    const cleanBadge = inlineText(badge)
    if (this.width < 28) { this.add(cleanVal, 'accent'); return }
    const row = sectionRuleParts(cleanVal, this.width, cleanBadge, ascii)
    this.lines.push(
      color(this.theme, 'borderMuted', row.head) + boldColor(this.theme, 'text', row.label + ' ') +
      color(this.theme, 'borderMuted', row.gap.slice(1)) +
      (row.badge ? color(this.theme, badgeTone, row.badge) + color(this.theme, 'borderMuted', row.tail) : ''),
    )
  }
}

function boldColor(theme: Theme, name: ThemeColor, text: string): string {
  if (process.env.NO_COLOR !== undefined || process.env.TERM === 'dumb') return text
  const maybeBold = (theme as { bold?: (s: string) => string }).bold
  const styled = typeof maybeBold === 'function' ? maybeBold(text) : text
  return color(theme, name, styled)
}

/** Inverse only the current tab and the single non-mutating primary action. */
function highlighted(theme: Theme, label: string): string {
  const padded = ` ${label} `
  const inverse = process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb' && theme.inverse?.(padded)
  return boldColor(theme, 'accent', inverse && inverse !== padded ? inverse : `[${label}]`)
}

function keycap(theme: Theme, label: string): string {
  const split = label.indexOf(' ')
  return color(theme, 'muted', '[') + boldColor(theme, 'accent', label.slice(0, split))
    + color(theme, 'text', label.slice(split)) + color(theme, 'muted', ']')
}

function canCancel(state: PaneState, actions: PaneActions): boolean {
  return !!actions.cancel && (state.busy ? !!state.loading : !!state.refreshing)
}

/** All tabs keep the same command order. A narrow pane drops whole shortcuts
 * before shortening a command, and the outer frame always shows x Close. */
function commandRow(state: PaneState, actions: PaneActions, theme: Theme, width: number, expanded: boolean): string {
  const t = (label: string) => tr(state.language, label)
  const wide = width >= 66
  const pending = canCancel(state, actions)
  const commands = [
    pending && 'c ' + t('Cancel'),
    !state.busy && 'd ' + t(wide ? 'Dashboard' : 'Web'),
    !state.busy && !state.refreshing && 'r ' + t(wide ? 'Refresh' : 'Sync'),
    state.watchPaused ? actions.live && !state.busy && '0 ' + t('Live') :
      'w ' + t(wide ? watchLabel(state.watch) : state.watch ? 'Pause' : 'Watch'),
    'f ' + t(expanded ? 'Restore' : wide ? 'Expand' : 'Full'),
    !actions.blur && 'x ' + t('Close'),
    !pending && state.dashboardUrl && actions.copyUrl && 'c ' + t('Copy URL'),
  ]
  let line = ''
  for (const label of commands) {
    if (!label) continue
    const next = (line ? ' ' : '') + keycap(theme, label)
    if (visibleWidth(line + next) <= width) line += next
  }
  return line
}

function gaugeText(ratio: number | null | undefined, width: number, shade: ThemeColor, theme: Theme): string {
  const parts = lineGaugeParts(ratio, width, process.env.TERM === 'dumb')
  return (parts.filled ? color(theme, shade, parts.filled) : '') + (parts.unfilled ? color(theme, 'borderMuted', parts.unfilled) : '')
}

/** Reserve space for the inspection button. The Issues tab retains the full text. */
function previewLines(text: string, width: number): string[] {
  const lines = wrapTextWithAnsi(inlineText(text), width)
  if (lines.length <= 2) return lines
  return [lines[0]!, truncateToWidth(lines.slice(1).join(' '), width, process.env.TERM === 'dumb' ? '~' : '…')]
}

function issueTitle(out: Lines, issue: Snapshot['issues'][number], index: number, live: boolean, preview = false): string {
  const ascii = process.env.TERM === 'dumb'
  const { mark, tone, tip } = findingSignal(issue, ascii, out.language)
  const title = inlineText(issueLabel(issue, index, live))
  const text = mark + (tone === 'success' ? (ascii ? ' - ' : ' · ') : ' ') + title
  const lines = preview ? previewLines(text, out.width) : wrapTextWithAnsi(text, out.width)
  for (const [i, line] of lines.entries()) {
    if (i === 0 && line.startsWith(mark)) {
      out.lines.push(boldColor(out.theme, tone, mark) + color(out.theme, 'text', line.slice(mark.length)))
    } else out.lines.push(color(out.theme, i === 0 ? tone : 'text', line))
  }
  return tip
}

/** Style the read-only proposal and approval alike. Strip terminal controls before adding color. */
export function fixPreviewLines(message: string, width: number, theme: Theme): string[] {
  if (width < 1) return []
  const out = new Lines(width, theme)
  const ascii = process.env.TERM === 'dumb'
  const ell = ascii ? '~' : '…'
  for (const line of safeText(message).split('\n')) {
    if (!line.startsWith('+ - ')) {
      out.add(line, line.startsWith('⚠') ? 'warning' : 'text')
    } else if (width < 10 || ascii) out.add(line, 'success')
    else {
      if (width >= 30) {
        const title = ' Proposed instruction '
        const rem = Math.max(0, width - 3 - title.length)
        out.lines.push(color(theme, 'success', '╭─' + title + '─'.repeat(rem) + '╮'))
      } else {
        out.add('╭' + '─'.repeat(width - 2) + '╮', 'success')
      }
      for (const row of wrapTextWithAnsi(line, width - 4)) {
        const text = truncateToWidth(row, width - 4, ell)
        out.add('│ ' + text + ' '.repeat(Math.max(0, width - 4 - visibleWidth(text))) + ' │', 'success')
      }
      out.add('╰' + '─'.repeat(width - 2) + '╯', 'success')
    }
  }
  return out.lines
}

function metrics(snap: Snapshot, out: Lines, compactMode = false): void {
  const { current_pct, peak_pct } = snap.context
  const ctxPct = number(current_pct) ? current_pct : number(peak_pct) ? peak_pct : null
  const ctxTone: ThemeColor = contextTone(snap, ctxPct) ?? 'text'
  const pairs: [string, string, ThemeColor][] = [
    ['Steps', compact(snap.counts.assistant_steps), 'text'], ['Tools', compact(snap.tools.calls), 'text'],
    ['Tokens', compact(snap.tokens.total), 'text'], ['Elapsed', duration(snap.timing.wall_clock_s), 'text'],
    ['Agents', compact(snap.counts.agents), 'text'],
  ]
  const hasContextGauge = !compactMode && number(current_pct) && snap.health.some(row =>
    /^context$/i.test(row.metric) && tone(row.status) !== 'muted' && contextReading(row.label, current_pct))
  if (!hasContextGauge) pairs.push(!number(current_pct) && number(peak_pct)
    ? ['Peak ctx', pct(peak_pct), ctxTone] : ['Context', pct(current_pct), ctxTone])
  if (number(snap.engine_usage?.cost?.usd)) pairs.push(['Cost', costText(snap.engine_usage.cost), 'text'])
  const groups = uiText(out.language, `${quantity(snap.counts.prompts, 'prompt')} · ${quantity(snap.counts.compactions, 'compaction')}`)
  const p95 = duration(snap.timing.p95_step_s)
  const inlineCounts = !compactMode && out.width >= visibleWidth(groups) + 17
  if (!compactMode) {
    out.heading('Session', inlineCounts ? groups : '')
    pairs.push(['p95', p95, 'text'])
  }
  // A column is only usable when every value fits. Never truncate numbers or units to force a grid.
  const gap = !compactMode && out.width >= 64 ? (process.env.TERM === 'dumb' ? ' | ' : ' │ ') : '  '
  for (const pair of pairs) pair[0] = out.t(pair[0])
  const widest = Math.max(...pairs.map(([key, value]) => visibleWidth(key + ' ' + value)))
  const columns = Math.max(1, Math.min(out.width >= 76 ? 4 : 3, Math.floor((out.width + gap.length) / (widest + gap.length))))
  const cellWidth = Math.max(1, Math.floor((out.width + gap.length) / columns) - gap.length)
  for (let i = 0; i < pairs.length; i += columns) {
    if (columns === 1) {
      const [label, value, shade] = pairs[i]!
      out.clip(label + ' ' + value, shade)
      continue
    }
    const row = pairs.slice(i, i + columns).map(([label, value, shade]) => {
      const pad = ' '.repeat(cellWidth - visibleWidth(label + ' ' + value))
      return color(out.theme, 'muted', label) + ' ' + boldColor(out.theme, shade, value) + pad
    }).join(color(out.theme, 'borderMuted', gap))
    out.lines.push(row.trimEnd())
  }
  const success = compactMode || !snap.health.some(row => /^tool[ _]success$/i.test(row.metric))
    ? out.t('Tool success') + ' ' + sessionReadings(snap).success : ''
  if (compactMode) out.clip(`${groups} · ${success} · p95 ${p95}`, 'muted')
  else if (!inlineCounts || success) out.add([inlineCounts ? '' : groups, success].filter(Boolean).join(' · '), 'muted')
}

function quality(snap: Snapshot, out: Lines, canView = false): void {
  const note = qualitySummary(snap, out.language)
  if (note) out.add(uiText(out.language, note) + (canView ? ' · q ' + out.t('Details') : ''), 'warning')
}

function trends(snap: Snapshot, out: Lines): void {
  const totals = snap.series.tokens.steps.map((_, i) => {
    const values = [snap.series.tokens.fresh[i], snap.series.tokens.cache_read[i], snap.series.tokens.cache_write[i], snap.series.tokens.output[i]]
    return values.every(number) ? values.reduce((sum, value) => sum + value, 0) : null
  })
  const sorted = [...snap.phases].sort((a, b) => a.start - b.start)
  const latest = inlineText(sorted.at(-1)?.name)
  const phasePrefix = out.language === 'zh-CN' ? '阶段 ' : 'Phase '
  const phaseBadge = out.tight && latest && out.width >= visibleWidth(latest) + 41 ? phasePrefix + latest : ''
  out.heading('Trends · earlier → later', phaseBadge)
  const items = ([
    ['Tokens/step', totals, 'success'], ['Step time', snap.series.durations.seconds, 'warning'], ['Context', snap.series.context.occupancy, 'accent'],
  ] as const).map(([label, values, shade]) => {
    const observed = values.filter(number)
    const scale = label === 'Context' ? snap.context.window : undefined
    const maxVal = observed.length ? (label === 'Step time' ? duration(Math.max(...observed)) : compact(Math.max(...observed))) : ''
    const maximum = maxVal ? (out.language === 'zh-CN' ? ` 峰值 ${maxVal}` : ` max ${maxVal}`) : ''
    return { label: out.t(label), values, shade, observed, scale, maximum }
  })
  const maxStatW = Math.max(0, ...items.map(it => visibleWidth(it.maximum)))
  const samples = Math.max(visibleWidth(out.t('Scale unavailable')), ...items.map(it => it.values.length))
  const ell = process.env.TERM === 'dumb' ? '~' : '…'
  for (const { label, values, shade, observed, scale, maximum } of items) {
    if (out.width >= 36) {
      const prefix = label + ' '.repeat(Math.max(0, 12 - visibleWidth(label)))
      const plotW = Math.max(1, Math.min(80, samples, out.width - visibleWidth(prefix) - maxStatW))
      const spark = truncateToWidth(sparkline(values, plotW, scale, out.language), plotW, ell)
      const sparkTone: ThemeColor = observed.length ? shade : 'muted'
      const padSpark = ' '.repeat(Math.max(0, plotW - visibleWidth(spark)))
      out.lines.push(color(out.theme, 'muted', prefix) + color(out.theme, sparkTone, spark) + padSpark + color(out.theme, 'muted', maximum.padStart(maxStatW)))
    } else {
      out.clip(`${label}${maximum}`, 'muted')
      out.clip(sparkline(values, out.width, scale, out.language), observed.length ? shade : 'muted')
    }
  }
  if (!latest || phaseBadge) return
  const ascii = process.env.TERM === 'dumb'
  const arrow = ascii ? ' -> ' : ' → '
  const lead = ascii ? '... ' : '… '
  const phasesLabel = out.t('Phases') + ': '
  let crumb = (ascii ? '> ' : '▸ ') + latest
  for (let i = sorted.length - 2; i >= 0; i--) {
    const next = inlineText(sorted[i]!.name) + arrow + crumb
    if (visibleWidth(phasesLabel + (i ? lead : '') + next) > out.width) { crumb = lead + crumb; break }
    crumb = next
  }
  out.clip(sorted.length > 1 ? phasesLabel + crumb : out.t('Latest phase') + ': ' + latest, 'muted')
}

/** Some captures round the health badge to whole percentages. Keep the
 * more precise session reading when it denotes the same measurement. */
function contextReading(label: string, current: number | null): string | undefined {
  if (!number(current)) return
  const match = /^(\d+(?:\.\d+)?)%$/.exec(label.trim())
  if (match && (pct(Number(match[1])) === pct(current) || match[1] === String(Math.round(current)))) return pct(current)
}

function health(snap: Snapshot, out: Lines): void {
  out.heading('Health')
  const ascii = process.env.TERM === 'dumb'
  const ell = ascii ? '~' : '…'
  const icon = (shade: ThemeColor) => {
    const glyph = statusIcon(shade)
    if (!ascii) return glyph
    return glyph === '✓' ? '+' : glyph === '×' ? 'x' : glyph === '—' ? '-' : glyph
  }
  const readings = sessionReadings(snap)
  const cells = snap.health.map(row => {
    const metric = row.metric.replaceAll('_', ' ').toLowerCase()
    // An incomplete success rate must not hide failures we did observe.
    if (metric === 'errors' && snap.tools.unknown && number(snap.tools.failed)) {
      return snap.tools.failed
        ? { text: color(out.theme, 'error', `${ascii ? 'x' : '×'} ` + uiText(out.language, quantity(snap.tools.failed, 'observed failure'))), shade: 'error' as const }
        : { text: color(out.theme, 'muted', `${ascii ? '-' : '—'} ` + out.t('No failures observed')), shade: 'muted' as const }
    }
    const label = out.tight && metric === 'cache efficiency' ? 'Cache' : inlineText(metric.charAt(0).toUpperCase() + metric.slice(1))
    const raw = inlineText(row.label)
    const rawVal = metric === 'context' ? contextReading(raw, snap.context.current_pct) ?? raw
      : metric === 'tool success' ? readings.success
      : metric === 'cache efficiency' ? readings.cache ?? '—'
      : /^\d+(?:\.\d+)?%$/.test(raw) ? pct(Number(raw.slice(0, -1))) : raw
    const shade = !rawVal || ['?', 'N/A', '—'].includes(rawVal) ? 'muted' : tone(row.status)
    const shownVal = shade === 'muted' ? (ascii ? '-' : '—') : rawVal
    const text = color(out.theme, shade, icon(shade)) + color(out.theme, 'text', ` ${out.t(label)}: `)
      + color(out.theme, shade, shownVal)
    const trimmed = rawVal.trim()
    const match = shade !== 'muted' ? /^([<>])?(\d+(?:\.\d+)?)%$/.exec(trimmed) : null
    const ratio = match ? Number(match[2]) / 100 : undefined
    let suffix = ''
    if (!match && !out.tight && shade !== 'muted' && row.detail && out.width >= 64) {
      const detail = inlineText(row.detail).replace(
        /\. Based on (\d+\/\d+) assistant steps with measured output and generation time\.$/,
        out.language === 'zh-CN' ? ' · 已测量 $1 步' : ' · $1 steps measured')
      suffix = detail === rawVal ? '' : detail.startsWith(rawVal + ' ') ? detail.slice(rawVal.length) : ' · ' + detail
    }
    return { text, shade, ratio, suffix }
  })
  // In short panes pair adjacent readings only when their labels and units fit intact.
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]!, next = cells[i + 1]
    const left = cell.text
    const free = out.width - visibleWidth(cell.text)
    if (out.tight && next && (cell.ratio === undefined) === (next.ratio === undefined)) {
      const room = free - visibleWidth(next.text)
      const gauge = cell.ratio === undefined ? 0 : Math.min(12, Math.floor((room - 4) / 2))
      if (room >= 2 && (cell.ratio === undefined || gauge >= 4)) {
        const track = (v: typeof cell) => gauge ? ' ' + gaugeText(v.ratio, gauge, v.shade, out.theme) : ''
        out.lines.push(left + track(cell) + ' '.repeat(room - (gauge ? 2 * (gauge + 1) : 0))
          + next.text + track(next))
        i++
        continue
      }
    }
    if (cell.ratio !== undefined && out.width >= 36 && free >= 8) {
      const pad = Math.max(2, 28 - visibleWidth(cell.text))
      out.lines.push(left + ' '.repeat(pad) + gaugeText(cell.ratio, Math.min(16, free - pad), cell.shade, out.theme))
    } else {
      out.lines.push(truncateToWidth(left, out.width, ell) + (cell.suffix && free > 0
        ? color(out.theme, 'muted', truncateToWidth(cell.suffix, free, ell)) : ''))
    }
  }
}

function comparison(snap: Snapshot, out: Lines, full: boolean): void {
  if (!snap.auto_fix_comparison) return
  const { status } = snap.auto_fix_comparison
  const [title, ...details] = comparisonSummary(snap.auto_fix_comparison).split('\n')
  out.add(title, status === 'improved' ? 'success' : status === 'regressed' ? 'error' : status === 'inconclusive' ? 'warning' : 'accent')
  if (full) for (const line of details) out.add(line)
}

/** A fixed left rail keeps the finding, advice and its action visually connected. */
function finding(snap: Snapshot, out: Lines, live: boolean, inspect: boolean): void {
  const { theme, width } = out
  const index = priorityIndex(snap.issues)
  const issue = snap.issues[index]
  if (issue) {
    const ascii = process.env.TERM === 'dumb'
    const { mark, tone, tip } = findingSignal(issue, ascii, out.language)
    const rail = width < 28 ? '' : color(theme, tone, ascii ? '| ' : '┃ ')
    const room = width - visibleWidth(rail)
    const total = snap.counts.issues ?? snap.issues.length
    const title = inlineText(issueLabel(issue, index, false))
    const head = boldColor(theme, tone, mark)
    if (tone === 'success') out.lines.push(rail + head)
    const prefix = tone === 'success' ? '' : head + ' '
    for (const [i, line] of previewLines(title, Math.max(1, room - visibleWidth(prefix))).entries()) {
      out.lines.push(rail + (i ? ' '.repeat(visibleWidth(prefix)) : prefix) + boldColor(theme, 'text', line))
    }
    if (tip) for (const line of previewLines(tip, room)) out.lines.push(rail + color(theme, 'text', line))
    const step = inspect ? uniqueSteps(issue.steps)[0] : undefined
    const action = step === undefined ? '3 ' + out.t('All issues') : `e ${out.t('Step')} ${step}`
    let actions = highlighted(theme, action)
    const fix = live && inspect && autoFixId(issue)
    const more = total > 1 ? out.t('Issues') + ` (${total})` : out.t('Details')
    for (const item of [inspect && 'i ' + out.t('Ask AI'), fix && 'a ' + out.t('Preview fix'), step !== undefined && '3 ' + more]) {
      if (item && visibleWidth(actions + item) + 4 <= room) actions += '  ' + keycap(theme, item)
    }
    out.lines.push(rail + actions)
  } else if (unavailable(snap, 'issues')) out.add('— ' + out.t('Evidence unavailable'), 'muted')
  else out.add((process.env.TERM === 'dumb' ? '+ ' : '✓ ') + out.t('No observed issues.'), 'success')
}

/** Pair readings by meaning. A narrow pane loses gauges before it loses a value. */
function sessionRows(snap: Snapshot, out: Lines): void {
  const { theme, width, language } = out
  const { context, tools } = snap
  const ascii = process.env.TERM === 'dumb'
  const failures = failureBadge(tools.failed, language, ascii)
  const failureTone = tools.failed ? 'error' : 'muted'
  out.heading('Session', failures, failureTone)
  if (failures && (width < 28 || !sectionRuleParts(out.t('Session'), width, failures, ascii).badge)) {
    out.add(failures, failureTone)
  }
  const peak = !number(context.current_pct) && number(context.peak_pct)
  const fill = peak ? context.peak_pct : context.current_pct
  const { success, toolTone, cache, cacheTone } = sessionReadings(snap)
  type Reading = [string, string, ThemeColor?, number?]
  const pairs: [Reading, Reading][] = [
    [[peak ? 'Peak ctx' : 'Context', pct(fill), contextTone(snap, fill), fill ?? undefined], ['Tool success', success, toolTone]],
    [['Steps', compact(snap.counts.assistant_steps)], ['Tools', compact(tools.calls)]],
    [['Tokens', compact(snap.tokens.total)], ['Elapsed', duration(snap.timing.wall_clock_s)]],
    [['Cost', costText(snap.engine_usage?.cost)], cache ? ['Cache', cache, cacheTone] : ['p95', duration(snap.timing.p95_step_s)]],
  ]
  const metric = ([name, reading, shade, ratio]: Reading, size: number) => {
    const label = out.t(name)
    const icon = shade && reading !== '—' ? statusIcon(shade) : ''
    const sign = ascii && icon === '✓' ? '+' : ascii && icon === '×' ? 'x' : icon
    const value = sign ? sign + ' ' + reading : reading
    const room = size - visibleWidth(label + value) - 1
    const cells = ratio !== undefined && room >= 6 ? Math.min(18, room - 1) : 0
    const track = cells && ratio !== undefined ? gaugeText(ratio / 100, cells, shade ?? 'accent', theme) : ''
    return color(theme, 'muted', label + ' ') + track + ' '.repeat(Math.max(0, room - cells))
      + boldColor(theme, shade ?? 'text', value)
  }
  const left = Math.floor((width - 3) / 2), right = width - 3 - left
  for (const [a, b] of pairs) {
    const first = metric(a, left), second = metric(b, right)
    if (visibleWidth(first) <= left && visibleWidth(second) <= right) {
      out.lines.push(first + '   ' + second)
    } else {
      out.lines.push(metric(a, width), metric(b, width))
    }
  }
}

const peakKey = { time: 't', tokens: 'u' } as const

/** Spend the remaining height on actual samples. Never displace advice or coverage warnings. */
function triage(snap: Snapshot, out: Lines, live: boolean, actions: PaneActions | undefined, rows: number): void {
  const { width, theme, language } = out
  const zh = language === 'zh-CN'
  if (rows >= 16 && width >= 44) out.lines.push('')
  comparison(snap, out, false)
  finding(snap, out, live, !!actions?.inspect)
  if (out.tight && rows >= 15) out.lines.push('')
  sessionRows(snap, out)
  quality(snap, out, !!actions?.view)
  const n = snap.trajviz.warnings.length
  if (n) out.add((zh ? `${n} 条记录说明` : quantity(n, 'capture note')) + ' · f ' + out.t(width < 66 ? 'Full' : 'Expand'), 'warning')
  const ascii = process.env.TERM === 'dumb'
  const jump = actions?.step && width >= 32
  const activity = activityRows(snap, width - (jump ? 2 : 0), ascii, language)
  if (!activity.length || rows - out.lines.length < activity.length + (out.tight ? 1 : 2)) return
  if (out.tight && rows - out.lines.length > 1 + activity.length) out.lines.push('')
  out.heading('Activity', activityDirection(language, ascii))
  for (const row of activity) {
    const link = jump ? boldColor(theme, 'accent', peakKey[row.kind]) + ' ' : ''
    out.lines.push(link + color(theme, 'muted', row.label) + ' ' + color(theme, row.kind === 'time' ? 'accent' : 'success', row.chart)
      + ' ' + color(theme, 'text', row.peak))
  }
  const pattern = (zh ? snap.patterns?.insights_zh ?? snap.patterns?.insights : snap.patterns?.insights)?.[0]
  if (pattern && width >= 36 && rows - out.lines.length >= 4) {
    out.lines.push('')
    out.lines.push(keycap(theme, '4 ' + out.t('Patterns')) + '  ' + color(theme, 'text',
      truncateToWidth(inlineText(pattern.title), width - visibleWidth(out.t('Patterns')) - 6, ascii ? '~' : '…')))
    out.clip(pattern.evidence, 'muted')
  }
}

function overview(snap: Snapshot, out: Lines, compactMode: boolean, live = true, canView = false): void {
  comparison(snap, out, !compactMode)
  const index = priorityIndex(snap.issues)
  const top = snap.issues[index]
  const ascii = process.env.TERM === 'dumb'
  if (!compactMode) {
    const totalIssues = snap.counts.issues ?? snap.issues.length
    const count = uiText(out.language, quantity(totalIssues, 'issue') + (totalIssues === 1 ? ' · 3 Details' : ' · 3 All'))
    const badge = out.width >= visibleWidth(count) + 20
    out.heading('Top issues', top && badge ? count : '', 'accent')
    if (top) {
      const tip = issueTitle(out, top, index, live, true)
      if (tip) out.add((out.language === 'zh-CN' ? '下一步' : 'Next') + ': ' + tip)
      else if (top.detail || top.evidence) out.add(top.detail || top.evidence, 'muted')
      const topSteps = uniqueSteps(top.steps)
      const actions = [
        badge ? '' : count, topSteps.length ? `e Step ${topSteps[0]}` : '', 'i Ask AI',
        live && autoFixId(top) ? 'a Preview fix' : '',
      ]
      out.add(uiText(out.language, actions.filter(Boolean).join(' · ')), 'accent')
    } else out.add(unavailable(snap, 'issues') ? out.t('Issues unavailable. Evidence was not recorded.') : (ascii ? '+ ' : '✓ ') + out.t('No observed issues.'), unavailable(snap, 'issues') ? 'muted' : 'success')
  }
  metrics(snap, out, compactMode)
  if (!compactMode && snap.health.length) health(snap, out)
  quality(snap, out, !compactMode && canView)
  if (compactMode) {
    if (top) {
      const signal = findingSignal(top, ascii, out.language)
      out.clip(signal.mark + ' ' + top.title, signal.tone)
    }
    out.clip(uiText(out.language, quantity(snap.counts.issues ?? snap.issues.length, 'issue')) + (live ? ' · /obs pane' : ''), 'muted')
  }
  if (!compactMode) trends(snap, out)
}

/** The optional editor widget stays compact; detailed diagnostics live in the pane. */
function displaySnapshot(snap: Snapshot | EmptySnapshot | undefined, language?: Language) {
  if (!snap || snap.empty || language !== 'zh-CN') return snap
  return { ...snap, issues: snap.issues.map(issue => localizedIssue(language, issue)) }
}

export function renderOverview(source: Snapshot | EmptySnapshot | undefined, width: number, theme: Theme, language?: Language, saved = false): string[] {
  const snapshot = displaySnapshot(source, language)
  if (width <= 0) return []
  const cols = Math.floor(width)
  const out = new Lines(cols, theme, false, language)
  const ascii = process.env.TERM === 'dumb'
  if (saved) out.clip(out.t('Saved') + ' · /obs pane close', 'warning')
  else if (cols >= 44) out.lines.push(color(theme, 'accent', sectionRule('TrajViz', cols, '/obs pane · /obs dashboard', ascii)))
  else out.clip('TrajViz · /obs pane · /obs dashboard', 'accent')
  if (!snapshot || snapshot.empty) {
    out.clip(snapshot?.empty ? snapshot.reason : out.t('Waiting for session activity.'), 'muted')
    return out.lines
  }
  if (width < 30) {
    out.clip(uiText(language, `${quantity(snapshot.counts.assistant_steps, 'step')} · ${quantity(snapshot.tools.calls, 'tool')}`))
    out.clip(uiText(language, `${quantity(snapshot.tokens.total, 'token')}`) + ` · ${language === 'zh-CN' ? '上下文' : 'ctx'} ${pct(snapshot.context.current_pct)}`)
    out.clip(`${out.t('Elapsed')} ${duration(snapshot.timing.wall_clock_s)}`, 'muted')
    out.clip(uiText(language, quantity(snapshot.counts.issues ?? snapshot.issues.length, 'issue')) + (saved ? '' : ' · /obs pane'), snapshot.issues.length ? 'warning' : 'muted')
    return out.lines
  }
  overview(snapshot, out, true, !saved)
  return out.lines
}

function tools(snap: Snapshot, out: Lines, canView: boolean): void {
  out.heading('Tool calls')
  out.add(uiText(out.language, `${quantity(snap.tools.calls, 'call')} · ${out.t('Tool success')} ${sessionReadings(snap).success} · ${failures(snap.tools.failed, snap.tools.unknown)}`))
  const totalCalls = Math.max(1, snap.tools.calls || snap.tools.by_tool.reduce((s, r) => s + r.calls, 0))
  // The bar encodes volume. Only a measured failure gets the error color.
  const tools = snap.tools.by_tool.map(row => ({
    name: inlineText(row.tool), count: compact(row.calls), share: row.calls / totalCalls,
    detail: row.errors || row.errors === null || row.unknown
      ? uiText(out.language, failures(row.errors, row.unknown)) : '',
    failed: !!row.errors,
  }))
  const nameWidth = Math.max(0, ...tools.map(tool => visibleWidth(tool.name)))
  const countWidth = Math.max(0, ...tools.map(tool => tool.count.length))
  const suffixWidth = Math.max(0, ...tools.map(tool => visibleWidth(tool.detail)))
  const barWidth = Math.min(24, out.width - nameWidth - countWidth - (suffixWidth ? suffixWidth + 3 : 0) - 9)
  for (const tool of tools) {
    const mark = tool.failed ? process.env.TERM === 'dumb' ? 'x ' : '× ' : ''
    const tone = tool.failed ? 'error' : 'muted'
    const bar = gaugeText(tool.share, barWidth >= 6 ? barWidth : Math.max(1, Math.min(24, out.width - 8)), 'accent', out.theme)
    const visual = bar + color(out.theme, 'muted', ' ' + pct(tool.share * 100).padEnd(6))
    const name = boldColor(out.theme, 'text', tool.name)
    const detail = tool.detail ? color(out.theme, tone, ' ' + mark + tool.detail) : ''
    if (barWidth >= 6) {
      out.lines.push(name + ' '.repeat(1 + nameWidth - visibleWidth(name)) + visual + ' ' + tool.count.padStart(countWidth) + detail)
    } else {
      out.add(tool.name + ' · ' + tool.count)
      out.lines.push(visual)
      if (tool.detail) out.add(mark + tool.detail, tone)
    }
  }
  if (!tools.length) out.add(out.t('No tool calls recorded.'), 'muted')
  if (canView) out.add('v ' + out.t('Full tool ranking'), 'accent')
  out.heading('Files')
  if (unavailable(snap, 'file_interactions')) out.add(out.t('Unavailable: tool inputs were not recorded.'), 'muted')
  else {
    if (snap.availability?.file_interactions?.status === 'partial') out.add(out.t('Partial evidence: counts reflect recorded activity.'), 'warning')
    out.add(uiText(out.language, `${quantity(snap.files.unique, 'file')} · ${quantity(snap.files.reads, 'read')} · ${quantity(snap.files.writes, 'write')} · ${quantity(snap.files.searches, 'search', 'searches')}`))
    const ell = process.env.TERM === 'dumb' ? '~' : '…'
    for (const file of snap.files.top) {
      const counts = uiText(out.language, ` ${quantity(file.reads, 'read')} · ${quantity(file.writes, 'write')}`)
      const nameW = Math.max(8, out.width - visibleWidth(counts) - 1)
      out.lines.push(color(out.theme, 'text', truncateToWidth(inlineText(file.file), nameW, ell)) + color(out.theme, 'muted', ':' + counts))
    }
  }
  out.heading('Skills', snap.skills.length ? uiText(out.language, quantity(snap.skills.length, 'skill')) : '')
  for (const skill of snap.skills) out.add(`${skill.skill} · ${uiText(out.language, quantity(skill.calls, 'call'))}`)
  if (!snap.skills.length) out.add(unavailable(snap, 'skill_calls') ? out.t('Unavailable: tool inputs were not recorded.') : out.t('No skill calls recorded.'), 'muted')
}

function issues(snap: Snapshot, out: Lines, selected: number, citation: number, live: boolean, canStep = false): void {
  const ascii = process.env.TERM === 'dumb'
  const browse = snap.issues.length > 1 ? `j/k ${out.t('Browse')} · ${selected + 1}/${snap.issues.length}` : ''
  const badge = out.width >= visibleWidth(browse) + 15
  out.heading('Issues', badge ? browse : '', 'accent')
  if (!snap.issues.length) out.add(unavailable(snap, 'issues')
    ? (ascii ? '- ' + out.t('Issues unavailable: required evidence was not recorded.') : out.t('— Issues unavailable: required evidence was not recorded.'))
    : (ascii ? '+ ' : '✓ ') + out.t('No observed issues.'), unavailable(snap, 'issues') ? 'muted' : 'success')
  const issue = snap.issues[selected]
  if (issue) {
    const steps = uniqueSteps(issue.steps)
    const step = steps[citation]
    issueTitle(out, issue, selected, live)
    if (!badge && browse) out.clip(browse, 'muted')
    let controls = step === undefined ? '' :
      highlighted(out.theme, `e ${out.t('Step')} ${step}`)
    for (const action of ['i ' + out.t('Ask AI'), live && autoFixId(issue) && 'a ' + out.t('Preview fix')]) {
      if (!action) continue
      const button = keycap(out.theme, action)
      if (controls && visibleWidth(controls + button) + 2 > out.width) {
        out.lines.push(controls)
        controls = ''
      }
      controls += (controls ? '  ' : '') + button
    }
    out.lines.push(controls)
    if (!steps.length) out.clip(out.t('Steps') + ': —', 'muted')
    if (steps.length > 1) {
      // Shrink the visible range around the selected citation before clipping any step number.
      const more = process.env.TERM === 'dumb' ? '...' : '…'
      const total = steps.length
      for (let count = Math.min(8, total); count > 0; count--) {
        const start = Math.min(Math.max(0, citation - Math.floor(count / 2)), total - count)
        const visible = steps.slice(start, start + count).map((s, i) =>
          start + i === citation ? boldColor(out.theme, 'accent', `[${s}]`) : color(out.theme, 'muted', String(s)))
        const prefix = boldColor(out.theme, 'accent', '[/] ') + color(out.theme, 'muted', out.t('Steps') + ': ' + (start ? more + ' ' : ''))
        const suffix = start + count < total ? color(out.theme, 'muted', ' ' + more) : ''
        const line = prefix + visible.join(color(out.theme, 'muted', ', ')) + suffix
        if (visibleWidth(line) <= out.width) { out.lines.push(line); break }
        if (count === 1) out.clip(`[${step}]`, 'accent')
      }
    }
    if (issue.evidence) out.add(issue.evidence)
    if (issue.detail && !issue.title.includes(issue.detail) && issue.detail !== issue.evidence) out.add(issue.detail)
    const suggestion = issue.suggestion || issue.why
    if (suggestion) {
      const label = out.t('Suggestion') + ': '
      for (const line of wrapTextWithAnsi(label + safeText(suggestion), out.width)) {
        out.lines.push(line.startsWith(label)
          ? boldColor(out.theme, 'text', label) + color(out.theme, 'text', line.slice(label.length))
          : color(out.theme, 'text', line))
      }
    }
  }
  if (snap.issues.length > 1) {
    out.heading('Other issues')
    for (let i = 0; i < snap.issues.length; i++) {
      if (i === selected) continue
      const row = snap.issues[i]!
      const { mark, tone } = findingSignal(row, process.env.TERM === 'dumb', out.language)
      out.lines.push(truncateToWidth(color(out.theme, tone, mark) + color(out.theme, 'muted', ' ' + inlineText(issueLabel(row, i, live))),
        out.width, process.env.TERM === 'dumb' ? '~' : '…'))
    }
  }
  const omitted = (snap.counts.issues ?? snap.issues.length) - snap.issues.length
  if (omitted > 0) out.add(out.language === 'zh-CN'
    ? `另有 ${compact(omitted)} 个问题 · 打开仪表盘查看完整列表。`
    : `${quantity(omitted, 'more issue')} · open Dashboard for the complete list.`, 'muted')
  out.heading('Bottlenecks', canStep && snap.bottlenecks.length ? 'g ' + out.t('Go to step') : '', 'accent')
  if (!snap.bottlenecks.length) out.add(unavailable(snap, 'bottlenecks') ? out.t('Unavailable: timing evidence is incomplete.') : out.t('No bottlenecks detected.'), 'muted')
  const maxDur = Math.max(1, ...snap.bottlenecks.map(r => r.duration_s))
  for (const row of snap.bottlenecks) {
    const head = `#${row.step} · ${duration(row.duration_s)} · ${row.title}`
    if (out.width >= 52) {
      const barW = 8
      const ell = process.env.TERM === 'dumb' ? '~' : '…'
      const left = color(out.theme, 'warning', truncateToWidth(inlineText(head), out.width - barW - 2, ell))
      const pad = ' '.repeat(Math.max(2, out.width - visibleWidth(left) - barW))
      out.lines.push(left + pad + gaugeText(row.duration_s / maxDur, barW, 'warning', out.theme))
    } else {
      out.add(head, 'warning')
    }
    out.add(`  ${row.cause} · ${row.detail}`, 'muted')
  }
}

function patternSteps(sections: ReturnType<typeof patternSections>): number[] {
  return [...new Set(sections.flatMap(section => section.citations ?? []))]
}

function patterns(snap: Snapshot, out: Lines, canInspect: boolean, canView: boolean, selected?: number): void {
  const sections = patternSections(snap, out.language)
  const refs = canInspect ? patternSteps(sections) : []
  if (refs.length) {
    const step = selected !== undefined && refs.includes(selected) ? selected : refs[0]!
    const browse = refs.length > 1 ? '  [/] ' + out.t('Browse') : ''
    out.add(`e ${out.t('Step')} ${step}${browse}  g ${out.t('Go to step')}`, 'accent')
  }
  for (const section of sections) {
    out.heading(section.title)
    for (const line of section.lines) {
      if (canView && section.actions?.length && line === out.t('Step rankings · /obs view hotspots')) continue
      const shade: ThemeColor = line.startsWith('→ ') ? 'success' : (canView && section.actions?.length && line.includes('/obs view ')) ? 'muted' : 'text'
      out.add(line, shade)
    }
    if (section.citations?.length) {
      const steps = section.citations
      out.add(`${out.t(steps.length === 1 ? 'Step' : 'Steps')} ${steps.join(', ')}`, 'accent')
    }
    if (canView && section.actions?.length) {
      const cues = section.actions.map(a => a.command === 'view hotspots' ? 'h ' + out.t('Hotspots') : a.command === 'view data_quality' ? 'q ' + out.t('Data quality') : a.label)
      out.add(cues.join(' · '), 'accent')
    }
  }
}

function agents(snap: Snapshot, out: Lines, canInspect = false, canView = false): void {
  out.heading('Agents', snap.agents.length ? uiText(out.language, quantity(snap.agents.length, 'agent')) : '')
  if (!snap.agents.length) out.add(out.t('No agent activity recorded.'), 'muted')
  const ascii = process.env.TERM === 'dumb'
  const bullet = ascii ? '* ' : '● '
  for (const [idx, agent] of snap.agents.entries()) {
    if (idx > 0) out.lines.push('')
    out.lines.push(boldColor(out.theme, 'accent', truncateToWidth(bullet + inlineText(`${agent.label}${agent.type ? ` (${agent.type})` : ''}`), out.width, ascii ? '~' : '…')))
    const extra = [
      number(agent.cache_pct) ? out.t('Cache') + ' ' + pct(agent.cache_pct) : '',
      number(agent.gen_tps) ? `${agent.gen_tps.toFixed(1)} tok/s` : '',
    ].filter(Boolean).join(' · ')
    out.add(uiText(out.language, `  ${quantity(agent.steps, 'step')} · ${quantity(agent.tokens, 'token')} · ${quantity(agent.tool_calls, 'tool')} · ${duration(agent.duration_s)}${extra ? ' · ' + extra : ''}`))
    const failed = agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors
    if (failed !== 0 || agent.unknown_outcomes) {
      const shade = failed ? 'error' : 'muted'
      out.add('  ' + statusIcon(shade) + ' ' + uiText(out.language, failures(failed, agent.unknown_outcomes)), shade)
    }
    if (number(agent.spawned_by_step)) {
      const spawned = out.language === 'zh-CN' ? `在第 ${agent.spawned_by_step} 步启动` : `Spawned at step #${agent.spawned_by_step}`
      out.add('  ' + spawned + (canInspect ? ' · g ' + out.t('Go to step') : ''), 'accent')
    }
    if (agent.description) out.add('  ' + agent.description, 'muted')
  }
  if (snap.swimlane.lanes.length) {
    out.heading('Activity by step', snap.swimlane.total_steps ? uiText(out.language, quantity(snap.swimlane.total_steps, 'step')) : '')
    const inlineLabel = out.width >= 56
    const labelW = inlineLabel ? Math.min(14, Math.max(6, ...snap.swimlane.lanes.map(l => visibleWidth(inlineText(l.label))))) : 0
    const plotW = Math.max(1, Math.min(inlineLabel ? out.width - labelW - 2 : out.width, 70))
    const count = Math.max(1, snap.swimlane.total_steps)
    const activeChar = ascii ? '#' : '━'
    const idleChar = ascii ? '.' : '·'
    const ell = ascii ? '~' : '…'
    for (const lane of snap.swimlane.lanes) {
      let bar = ''
      for (let i = 0; i < plotW; i++) {
        // Steps are zero-based and both segment endpoints are inclusive. Compare
        // whole products so an exact cell boundary never spills into a neighbor.
        const hit = lane.segments.some(segment => segment.start * plotW < (i + 1) * count && (segment.end + 1) * plotW > i * count)
        bar += color(out.theme, hit ? 'accent' : 'borderMuted', hit ? activeChar : idleChar)
      }
      if (inlineLabel) {
        const lbl = truncateToWidth(inlineText(lane.label), labelW, ell)
        const pad = ' '.repeat(Math.max(0, labelW - visibleWidth(lbl)))
        out.lines.push(color(out.theme, 'muted', lbl) + pad + '  ' + bar)
      } else {
        out.clip(lane.label, 'muted')
        out.lines.push(bar)
      }
    }
    if (plotW >= 18) {
      const startLbl = out.t('Step 0'), endLbl = count > 1 ? out.t(`Step ${count - 1}`) : ''
      const scalePad = ' '.repeat(Math.max(1, plotW - visibleWidth(startLbl + endLbl)))
      out.lines.push((inlineLabel ? ' '.repeat(labelW + 2) : '') + color(out.theme, 'muted', startLbl + scalePad + endLbl))
    }
    out.add((canView ? 'v ' + out.t('Agent swimlane') + ' · ' : '') + 'd ' + out.t('Dashboard'), 'accent')
  }
}

function context(snap: Snapshot, out: Lines): void {
  out.heading('Context window')
  const ctxPct = number(snap.context.current_pct) ? snap.context.current_pct : number(snap.context.peak_pct) ? snap.context.peak_pct : null
  const ctxShade: ThemeColor = contextTone(snap, ctxPct) ?? 'accent'
  out.add(`${out.t('Current')} ${pct(snap.context.current_pct)} · ${out.t('peak')} ${pct(snap.context.peak_pct)}`)
  if (ctxPct !== null && out.width >= 24) {
    const barW = Math.min(36, out.width - 8)
    out.lines.push(gaugeText(ctxPct / 100, barW, ctxShade, out.theme) + ' ' + boldColor(out.theme, ctxShade, pct(ctxPct)))
  }
  const { current_occupancy, peak_occupancy, window } = snap.context
  const showPeak = !number(current_occupancy) && number(peak_occupancy) && number(window)
  const zh = out.language === 'zh-CN'
  const count = showPeak ? out.t('Peak') + ' ' + measured(peak_occupancy) : measured(current_occupancy)
  out.add(zh ? `${count} / ${measured(window)} 令牌` : `${count} of ${measured(window)} tokens`)
  out.add(`${out.t('Window source')}: ${out.t(snap.context.window_source)}`, 'muted')
  if (snap.context.window_note) out.add(snap.context.window_note, 'muted')
  out.add(zh ? `压缩 ${measured(snap.context.compaction_count)} 次 · 最大降幅 ${compact(snap.context.largest_drop)}`
    : `${quantity(snap.context.compaction_count, 'compaction')} · largest drop ${compact(snap.context.largest_drop)}`)
  const samples = snap.series.context.occupancy
  if (number(window) && window > 0 && samples.some(sample => number(sample) && sample >= window / 32)) {
    out.clip(out.t('Occupancy (earlier → later)'), 'muted')
    out.clip(sparkline(samples, out.width, window, out.language), 'accent')
  }
  if (snap.series.context.compactions.length) out.add(`${zh ? '压缩轮次' : 'Compactions at turns'}: ${snap.series.context.compactions.join(', ')}`, 'warning')
  out.heading('Token use')
  const totalTok = number(snap.tokens.total) && snap.tokens.total > 0 ? snap.tokens.total : 0
  const showMini = totalTok > 0 && out.width >= 44
  for (const [key, value] of Object.entries(snap.tokens)) {
    const base = `${out.t(inlineText(key.replaceAll('_', ' ')))}: ${measured(value)}`
    if (showMini && key !== 'total' && number(value)) {
      const share = pct((value / totalTok) * 100)
      const right = `${gaugeText(value / totalTok, 10, 'accent', out.theme)} ${color(out.theme, 'muted', share.padStart(6))}`
      const rightW = visibleWidth(right)
      const left = color(out.theme, 'text', truncateToWidth(base, Math.max(10, out.width - rightW - 2), process.env.TERM === 'dumb' ? '~' : '…'))
      const pad = ' '.repeat(Math.max(2, out.width - visibleWidth(left) - rightW))
      out.lines.push(left + pad + right)
    } else {
      out.add(base)
    }
  }
  quality(snap, out)
}

function timeline(snap: Snapshot, out: Lines, errorsOnly: boolean, canView: boolean): void {
  const rows = timelineEntries(snap, errorsOnly, out.width, undefined, out.language)
  out.heading(errorsOnly ? 'Errors only' : 'Recent steps', rows.length ? uiText(out.language, quantity(rows.length, 'step')) : '')
  out.add(uiText(out.language, (errorsOnly ? 'e Show all' : 'e Errors only') + ' · g Go to step · ') +
    (canView ? 't ' + out.t('Full timeline') : 'd ' + out.t('Full workflow')), 'accent')
  if (!rows.length) out.add(out.t(errorsOnly ? 'No recorded errors in these steps.' : 'No timeline steps yet.'), errorsOnly ? 'success' : 'muted')
  const note = timelineNote(snap, errorsOnly, out.language)
  if (note) out.add(note, 'muted')
  const ascii = process.env.TERM === 'dumb'
  const ell = ascii ? '~' : '…'
  const pipe = ascii ? '  | ' : '  │ '
  let sawTurn = false
  for (const row of rows) {
    if (row.earlier) {
      if (sawTurn) out.lines.push('')
      sawTurn = false
      out.lines.push(color(out.theme, 'muted', out.width >= 28 ? sectionRule(out.t('Earlier findings'), out.width, '', ascii) : out.t('Earlier findings')))
    }
    if (row.divider) {
      if (sawTurn) out.lines.push('')
      sawTurn = true
      const div = ascii ? row.divider.replaceAll('─', '-') : row.divider
      const rem = Math.max(0, out.width - visibleWidth(div))
      out.lines.push(color(out.theme, 'accent', div) + (rem >= 2 ? color(out.theme, 'borderMuted', horizontalRule(rem, ascii)) : ''))
    }
    const roleColor = row.failed ? 'error' : row.user ? 'accent' : undefined
    out.add(row.header, roleColor ?? (row.unknown ? 'muted' : 'text'))
    if (row.preview) {
      const text = truncateToWidth(safeText(row.preview).replace(/\n/g, ' '), Math.max(1, out.width - 4), ell)
      out.lines.push(color(out.theme, roleColor ?? 'borderMuted', pipe) + color(out.theme, 'muted', text))
    }
  }
}

function scrollOffset(data: string, offset: number, page: number, max: number): number {
  if (matchesKey(data, Key.down) || matchesKey(data, 'j')) offset++
  else if (matchesKey(data, Key.up) || matchesKey(data, 'k')) offset--
  else if (matchesKey(data, Key.pageDown)) offset += page
  else if (matchesKey(data, Key.pageUp)) offset -= page
  else if (matchesKey(data, Key.home)) offset = 0
  else if (matchesKey(data, Key.end)) offset = max
  return Math.max(0, Math.min(max, offset))
}

/** A Pi-owned custom screen/overlay; never replaces Pi's terminal renderer. */
export class ObsPane implements Component {
  private offset = 0
  private bodyRows = 1
  private maxOffset = 0
  private localTab: number | undefined
  private lastTab = -1
  private issueKey?: string
  private issueStep?: number
  private patternStep?: number
  private selection?: string
  private jump?: string
  private errorsOnly = false
  private controlsHidden = false
  private guide?: { offset: number; page: number; max: number }
  expanded = false

  constructor(
    private readonly state: () => PaneState,
    private readonly actions: PaneActions,
    private readonly theme: Theme,
    private readonly options: { rows?: () => number } = {},
  ) {}

  invalidate(): void { /* Render from current state; no mutable frame cache. */ }

  get footer(): string {
    if (this.guide) return '? / Esc ' + tr(this.state().language, 'Back')
    if (this.jump !== undefined) return tr(this.state().language, 'Enter inspect · Esc cancel')
    return uiText(this.state().language, 'Esc prompt · x Close')
  }

  private canReopen(state: PaneState): boolean {
    return !state.busy && !!this.actions.last && (this.actions.hasLast?.() ?? true)
  }

  /** Returning from a saved session reuses the mounted overlay. Never carry
   * its selected detector, citations or error filter into another run. */
  private syncSelection(state: PaneState): void {
    const snap = state.snapshot
    const key = (state.watchPaused ? 'saved:' : 'live:') + (snap && !snap.empty ? snap.transcript.session_id : '')
    if (this.selection === key) return
    this.selection = key
    this.issueKey = this.issueStep = this.patternStep = this.jump = undefined
    this.errorsOnly = false
    this.offset = 0
  }

  private selectedIssue(items: Snapshot['issues']): number {
    if (this.tab() === 2 && this.issueKey !== undefined) {
      const match = issueCursorKeys(items).indexOf(this.issueKey)
      if (match >= 0) return match
      this.issueKey = undefined
      this.issueStep = undefined
    }
    return priorityIndex(items)
  }

  private citation(steps: number[]): number {
    return this.tab() === 2 && this.issueStep !== undefined ? Math.max(0, steps.indexOf(this.issueStep)) : 0
  }

  /** A read-only layer over the current tab. Its scrolling never moves the selected issue or step. */
  private renderGuide(width: number, rows: number, state: PaneState): string[] {
    const guide = this.guide!
    const tab = this.tab()
    const ascii = process.env.TERM === 'dumb'
    const snap = !state.snapshot?.empty ? state.snapshot : undefined
    const issue = snap && (tab === 0 || tab === 2) ? snap.issues[this.selectedIssue(snap.issues)] : undefined
    const inspect = !state.busy && this.actions.inspect ? issue : undefined
    const browse = tab === 2 && (snap?.issues.length ?? 0) > 1
    const refs = tab === 3 && snap && this.actions.step && !state.busy ? patternSteps(patternSections(snap, state.language)) : []
    const issueSteps = issue ? uniqueSteps(issue.steps) : []
    const step = issue ? issueSteps[this.citation(issueSteps)] : refs.find(n => n === this.patternStep) ?? refs[0]
    const view = !state.busy && this.actions.view ? snap : undefined
    const pending = canCancel(state, this.actions)
    const peaks = !state.busy && this.actions.step && tab === 0 && snap ? activityRows(snap, 80, ascii, state.language) : []
    const arrows = ascii ? 'Up / Down' : '↑ / ↓'
    const entries = shortcutRows([
      browse && ['j / k', 'Next / previous issue'],
      (tab === 2 && issueSteps.length > 1 || refs.length > 1) && ['[ / ]', 'Previous / next cited step'],
      (inspect || refs.length > 0) && step !== undefined && ['e', 'Inspect step ' + step],
      inspect && ['i', 'Ask AI about this issue'],
      inspect && !state.watchPaused && !!autoFixId(inspect) && ['a', 'Preview fix'],
      ...peaks.map(row => [peakKey[row.kind], state.language === 'zh-CN'
        ? `查看${row.label.trim()}峰值 · 第${row.step}步`
        : `Inspect peak ${row.label.trim().toLowerCase()} · step ${row.step}`] as const),
      snap && tab === 6 && ['e', this.errorsOnly ? 'Show all steps' : 'Show errors only'],
      snap && this.actions.step && !state.busy && [2, 3, 4, 6].includes(tab) && ['g', 'Go to step'],
      view && (tab === 3 || (tab === 0 && !!qualitySummary(view))) && ['q', 'Inspect data quality'],
      view && tab === 1 && ['v', 'Full tool ranking'],
      view && tab === 3 && view.availability?.hotspots?.status !== 'unavailable' && ['h', 'Inspect hotspots'],
      view && tab === 4 && ['v', 'Inspect agent activity'],
      view && tab === 6 && ['t', 'Full timeline'],
      [ascii ? '1-7' : '1–7', 'Select a tab'],
      ['Tab / Shift+Tab', 'Next / previous tab'],
      this.maxOffset > 0 && [browse ? arrows : arrows + (ascii ? ' or j/k' : ' · j / k'), 'Scroll'],
      this.maxOffset > 0 && ['PgUp / PgDn', 'Scroll one page'],
      this.maxOffset > 0 && ['Home / End', 'First / last row'],
      !state.busy && !state.refreshing && ['r', 'Refresh session'],
      !state.watchPaused && ['w', state.watch ? 'Turn off live watch' : 'Turn on live watch'],
      !state.busy && ['d', 'Open dashboard'],
      pending ? ['c', 'Cancel loading'] : !!state.dashboardUrl && this.actions.copyUrl && ['c', 'Copy dashboard URL'],
      this.canReopen(state) && ['l', 'Reopen last result'],
      state.watchPaused && this.actions.live && !state.busy && ['0', 'Return to live session'],
      ['f', this.expanded ? 'Restore pane' : 'Expand pane'],
      ['z', this.controlsHidden ? 'Show controls' : 'Hide controls'],
      this.actions.blur && ['Esc', 'Return to prompt'],
      [this.actions.blur ? 'x' : 'Esc / x', 'Close pane'],
    ], width, ascii, state.language)
    const out = new Lines(width, this.theme, false, state.language)
    if (rows >= 3 && width >= 20) out.heading('Pane shortcuts')
    const available = rows - out.lines.length
    const overflow = entries.length > available && available > 1
    guide.page = available - (overflow ? 1 : 0)
    guide.max = Math.max(0, entries.length - guide.page)
    guide.offset = Math.min(guide.offset, guide.max)
    for (const { key, label } of entries.slice(guide.offset, guide.offset + guide.page)) {
      out.lines.push(color(this.theme, 'accent', key) + color(this.theme, 'text', label))
    }
    if (overflow) out.clip(`${ascii ? 'Up/Down' : '↑/↓'} ${guide.offset + 1}-${guide.offset + guide.page}/${entries.length}`, 'muted')
    return out.lines
  }

  private tab(): number {
    const value = this.localTab ?? this.state().tab
    return Number.isInteger(value) ? Math.max(0, Math.min(TABS.length - 1, value)) : 0
  }

  private select(tab: number): void {
    if (this.actions.selectTab) this.actions.selectTab(tab)
    else this.localTab = tab
    this.offset = 0
    this.actions.changed()
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return
    this.syncSelection(this.state())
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
    if (matchesKey(data, Key.question) || (this.guide && matchesKey(data, Key.escape))) {
      if (!isKeyRepeat(data)) {
        this.guide = this.guide ? undefined : { offset: 0, page: 1, max: 0 }
        this.actions.changed()
      }
      return
    }
    if (this.guide) {
      const { offset, page, max } = this.guide
      this.guide.offset = scrollOffset(data, offset, page, max)
      if (offset !== this.guide.offset) this.actions.changed()
      return
    }
    const stateNow = this.state()
    if (this.tab() === 6 && matchesKey(data, 'e')) {
      this.errorsOnly = !this.errorsOnly
      this.offset = 0
      this.actions.changed()
      return
    }
    if (!stateNow.busy && [2, 3, 4, 6].includes(this.tab()) && matchesKey(data, 'g') && this.actions.step) {
      const currentSnap = this.state().snapshot
      if (!currentSnap || currentSnap.empty) return
      this.jump = ''
      this.actions.changed()
      return
    }
    if (this.tab() === 0 && this.actions.step && !stateNow.busy && stateNow.snapshot && !stateNow.snapshot.empty
        && !isKeyRepeat(data) && (matchesKey(data, peakKey.time) || matchesKey(data, peakKey.tokens))) {
      const target = activityRows(stateNow.snapshot, 80).find(row => matchesKey(data, peakKey[row.kind]))
      if (target) this.actions.step(target.step)
      return
    }
    if (!stateNow.busy && this.actions.view && stateNow.snapshot && !stateNow.snapshot.empty) {
      const currentTab = this.tab()
      if ((matchesKey(data, 'q') || matchesKey(data, 'v')) && (currentTab === 0 && Boolean(qualitySummary(stateNow.snapshot)) || currentTab === 3)) {
        this.actions.view('data_quality')
        return
      }
      if (matchesKey(data, 'h') && currentTab === 3 && stateNow.snapshot.availability?.hotspots?.status !== 'unavailable') {
        this.actions.view('hotspots')
        return
      }
      if (matchesKey(data, 'v') && currentTab === 1) return this.actions.view('tool_usage')
      if (matchesKey(data, 't') && currentTab === 6) return this.actions.view('workflow')
      if ((matchesKey(data, 'v') || matchesKey(data, 's')) && currentTab === 4) {
        this.actions.view('agent_swimlane')
        return
      }
    }
    for (const [i, key] of TAB_KEYS.entries()) if (matchesKey(data, key)) { this.select(i); return }
    if (matchesKey(data, Key.escape) && this.actions.blur) return this.actions.blur()
    if (matchesKey(data, Key.escape) || matchesKey(data, 'x')) { this.actions.close(); return }
    if (matchesKey(data, 'f')) {
      this.expanded = !this.expanded
      if (this.tab() === 0) this.offset = 0
      this.actions.expand?.()
      this.actions.changed()
      return
    }
    if (matchesKey(data, 'z')) { this.controlsHidden = !this.controlsHidden; this.actions.changed(); return }
    if (matchesKey(data, '0') && this.state().watchPaused && !this.state().busy) return this.actions.live?.()
    if (matchesKey(data, 'c') && !isKeyRepeat(data)) {
      if (canCancel(stateNow, this.actions)) return this.actions.cancel?.()
      if (stateNow.dashboardUrl) return this.actions.copyUrl?.()
    }
    const change = data === '[' || matchesKey(data, Key.leftbracket) || matchesKey(data, Key.left) ? -1
      : data === ']' || matchesKey(data, Key.rightbracket) || matchesKey(data, Key.right) ? 1 : 0
    const snap = stateNow.snapshot
    if (snap && !snap.empty && this.tab() === 3 && this.actions.step && (change || matchesKey(data, 'e'))) {
      const refs = patternSteps(patternSections(snap, stateNow.language))
      const index = this.patternStep === undefined ? 0 : Math.max(0, refs.indexOf(this.patternStep))
      if (change && refs.length > 1) {
        this.patternStep = refs[(index + change + refs.length) % refs.length]
        this.offset = 0
        return this.actions.changed()
      }
      if (!change && refs.length && !stateNow.busy) return this.actions.step(refs[index]!, refs)
    }
    if (change && snap && !snap.empty && this.tab() === 2) {
      const index = this.selectedIssue(snap.issues)
      const steps = uniqueSteps(snap.issues[index]?.steps ?? [])
      if (steps.length > 1) {
        this.issueKey = issueCursorKeys(snap.issues)[index]
        this.issueStep = steps[(this.citation(steps) + change + steps.length) % steps.length]
        this.offset = 0
        return this.actions.changed()
      }
    }
    if (matchesKey(data, Key.left) || matchesKey(data, Key.shift('tab'))) { this.select((this.tab() + TABS.length - 1) % TABS.length); return }
    if (matchesKey(data, Key.right) || matchesKey(data, Key.tab)) { this.select((this.tab() + 1) % TABS.length); return }
    if (matchesKey(data, 'r')) { if (!this.state().busy && !this.state().refreshing) this.actions.refresh(); return }
    if (matchesKey(data, 'l')) { if (!this.state().busy && !isKeyRepeat(data)) this.actions.last?.(); return }
    if (matchesKey(data, 'd') && !stateNow.busy && !isKeyRepeat(data)) return this.actions.dashboard()
    if (matchesKey(data, 'w') && !stateNow.watchPaused && !isKeyRepeat(data)) return this.actions.toggleWatch()
    const state = this.state()
    const items = state.snapshot && !state.snapshot.empty ? state.snapshot.issues : []
    const selected = this.tab() === 0 || this.tab() === 2 ? this.selectedIssue(items) : -1
    const active = items[selected]
    if (active) {
      if (this.tab() === 2 && items.length > 1 && (matchesKey(data, 'j') || matchesKey(data, 'k'))) {
        const index = (selected + (matchesKey(data, 'j') ? 1 : -1) + items.length) % items.length
        this.issueKey = issueCursorKeys(items)[index]
        this.issueStep = undefined
        this.offset = 0
        this.actions.changed()
        return
      }
      if (!state.busy) {
        const activeSteps = uniqueSteps(active.steps)
        const step = activeSteps[this.citation(activeSteps)]
        if (matchesKey(data, 'e') && step !== undefined) return this.actions.inspect?.('evidence', active, step)
        if (matchesKey(data, 'i')) return this.actions.inspect?.('ask', active, step)
        if (matchesKey(data, 'a') && !state.watchPaused && autoFixId(active)) return this.actions.inspect?.('fix', active)
      }
    }
    const previous = this.offset
    this.offset = scrollOffset(data, previous, this.bodyRows, this.maxOffset)
    if (previous !== this.offset) this.actions.changed()
  }

  render(columns: number): string[] {
    if (columns < 1) return []
    const width = Math.floor(columns)
    const state = this.state()
    this.syncSelection(state)
    const requested = this.options.rows?.() ?? Math.max(12, (process.stdout.rows || 28) - 4)
    const rows = Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : 24)
    if (this.guide) return this.renderGuide(width, rows, state)
    const tab = this.tab()
    if (tab !== this.lastTab) { this.offset = 0; this.lastTab = tab }
    const ascii = process.env.TERM === 'dumb'
    const ell = ascii ? '~' : '…'
    const header = new Lines(width, this.theme, false, state.language)
    const t = (text: string) => tr(state.language, text)
    const watch = t(state.watch && state.watchPaused ? 'Watch: Paused' : watchLabel(state.watch))
    const brief = tab === 0 && !this.expanded
    const caret = ascii ? '> ' : '▸ '
    const title = caret + (tab + 1) + ' ' + t(TABS[tab]!)
    const snap = displaySnapshot(state.snapshot, state.language)
    if (this.controlsHidden) {
      header.clip(title + ' · z ' + t('Show controls') + (brief ? '' : ' · ' + watch), 'muted')
    } else {
      // Pi's inverse or bracketed active tab uses two cells of padding.
      const tabs = paneTabs(width, tab, state.language, 22).map((name, i) => {
        const label = String(i + 1) + (name ? ' ' + name : '')
        return i === tab ? highlighted(this.theme, label) : color(this.theme, 'muted', label)
      }).join(' ')
      header.lines.push(tabs && visibleWidth(tabs) <= width ? tabs : highlighted(this.theme, (tab + 1) + ' ' + t(TABS[tab]!)))
    }
    if (state.watchPaused) header.clip(uiText(state.language, '0 Live · Saved session') + ' · ' + (state.snapshot && !state.snapshot.empty ? state.snapshot.transcript.session_id : ''), 'warning')
    if (this.jump !== undefined) header.clip(t('Step') + ' ' + this.jump + '_', 'accent')
    if (state.notice) {
      const bar = color(this.theme, state.notice.tone, ascii ? '| ' : '┃ ')
      if (state.notice.tone === 'error') {
        for (const line of wrapTextWithAnsi(safeText(state.notice.message), Math.max(1, width - 2))) {
          header.lines.push(bar + color(this.theme, 'error', truncateToWidth(line, Math.max(1, width - 2), ell)))
        }
      } else {
        header.lines.push(bar + color(this.theme, state.notice.tone, truncateToWidth(safeText(state.notice.message).replace(/\n/g, ' '), Math.max(1, width - 2), ell)))
      }
    }
    if (state.setup || state.busy || state.refreshing) {
      const statusText = state.setup || t(state.loading === 'dashboard' ? 'Opening the dashboard…'
        : state.refreshing && !state.busy ? 'Refreshing session…' : 'Analyzing session…')
      const m = /\((\d+)\s*\/\s*(\d+)\)/.exec(statusText)
      const busyMark = ascii ? '... ' : '⏳ '
      const fullLine = busyMark + inlineText(statusText)
      if (m && Number(m[2]) > 0 && visibleWidth(fullLine) + 9 <= width) {
        header.lines.push(color(this.theme, 'accent', fullLine) + ' ' + gaugeText(Number(m[1]) / Number(m[2]), 8, 'accent', this.theme))
      } else {
        header.add(busyMark + statusText, 'accent')
        if (m && Number(m[2]) > 0 && width >= 20) {
          header.lines.push(gaugeText(Number(m[1]) / Number(m[2]), Math.min(20, width), 'accent', this.theme))
        }
      }
    }
    if (state.error) {
      const bar = color(this.theme, 'error', ascii ? '| ' : '┃ ')
      const errW = Math.max(1, width - 2)
      const errMark = ascii ? 'x ' : '× '
      for (const line of wrapTextWithAnsi(safeText(`${errMark}${t('Unable to refresh')}: ${state.error}`), errW)) {
        header.lines.push(bar + color(this.theme, 'error', truncateToWidth(line, errW, ell)))
      }
      header.lines.push(bar + color(this.theme, 'muted', truncateToWidth(t(state.snapshot ? 'Showing the last snapshot. Press r to retry.' : 'Press r to retry, or x to close.'), errW, ell)))
    } else if (state.commandError) {
      const bar = color(this.theme, 'error', ascii ? '| ' : '┃ ')
      const errW = Math.max(1, width - 2)
      const errMark = ascii ? 'x ' : '× '
      for (const line of wrapTextWithAnsi(safeText(`${errMark}${t('Command failed')}: ${state.commandError}`), errW)) {
        header.lines.push(bar + color(this.theme, 'error', truncateToWidth(line, errW, ell)))
      }
    }
    if (!brief && state.dashboardUrl) header.add(t('Dashboard') + ': ' + state.dashboardUrl, 'muted')
    const renderBody = (bodyWidth: number): Lines => {
      const out = new Lines(bodyWidth, this.theme, rows < 24, state.language)
      if (!snap || snap.empty) {
        if (state.setup) out.add(t('You can close this pane while setup continues.'), 'muted')
        else if (!state.busy && !state.error) out.add(snap?.empty ? snap.reason : t('No snapshot yet. Press r, or start a turn.'), 'muted')
      } else {
        if (brief) triage(snap, out, !state.watchPaused, state.busy ? undefined : this.actions, this.bodyRows)
        else if (tab === 0) overview(snap, out, false, !state.watchPaused, !!this.actions.view)
        else if (tab === 1) tools(snap, out, !state.busy && !!this.actions.view)
        else if (tab === 2) {
          // Keep action identity independent of localized titles and suggestions.
          const selected = this.selectedIssue(state.snapshot && !state.snapshot.empty ? state.snapshot.issues : [])
          issues(snap, out, selected, this.citation(uniqueSteps(snap.issues[selected]?.steps ?? [])), !state.watchPaused, !state.busy && !!this.actions.step)
        }
        else if (tab === 3) patterns(snap, out, !state.busy && !!this.actions.step, !state.busy && !!this.actions.view, this.patternStep)
        else if (tab === 4) agents(snap, out, !state.busy && !!this.actions.step, !state.busy && !!this.actions.view)
        else if (tab === 5) context(snap, out)
        else timeline(snap, out, this.errorsOnly, !state.busy && !!this.actions.view)
        if (!brief && snap.trajviz.warnings.length) {
          out.heading('Capture notes')
          for (const warning of snap.trajviz.warnings) out.add(warning, 'warning')
        }
      }
      return out
    }
    // A very short terminal still gets a close hint and at least one body line.
    if (rows <= 2) {
      const hint = this.jump === undefined ? `? ${t('Keys')} · x ${t('Close')}` : `${t('Step')} ${this.jump}_`
      const last = color(this.theme, 'muted', truncateToWidth(hint, width, ell))
      return rows === 1 ? [last] : [truncateToWidth(renderBody(width).lines[0] ?? header.lines[0]!, width, ell), last]
    }
    const controls = !this.controlsHidden && rows >= 8 && header.lines.length + 3 <= rows
      ? commandRow(state, this.actions, this.theme, width, this.expanded) : ''
    const showFooterRule = !!controls && rows >= 24 && width >= 20
    const footerRows = 1 + Number(showFooterRule) + Number(!!controls)
    const maxHeader = Math.max(1, rows - footerRows - 1)
    if (header.lines.length > maxHeader) header.lines.splice(maxHeader)
    this.bodyRows = Math.max(1, rows - header.lines.length - footerRows)
    let body = renderBody(width)
    const needsScrollbar = body.lines.length > this.bodyRows && width >= 24
    if (needsScrollbar) body = renderBody(width - 2)
    this.maxOffset = Math.max(0, body.lines.length - this.bodyRows)
    this.offset = Math.max(0, Math.min(this.maxOffset, this.offset))
    const slice = body.lines.slice(this.offset, this.offset + this.bodyRows)
    let page: string[]
    if (needsScrollbar) {
      const bar = scrollbarColumn(body.lines.length, this.bodyRows, this.offset, this.bodyRows, ascii)
      const contentW = width - 2
      page = Array.from({ length: this.bodyRows }, (_, i) => {
        const line = truncateToWidth(slice[i] ?? '', contentW, ell)
        const pad = ' '.repeat(Math.max(0, contentW - visibleWidth(line)))
        const glyph = bar[i] ?? ' '
        const isThumb = glyph === (ascii ? '#' : '┃')
        return line + pad + ' ' + color(this.theme, isThumb ? 'accent' : 'borderMuted', glyph)
      })
    } else {
      page = Array.from({ length: this.bodyRows }, (_, i) => slice[i] ?? '')
    }
    const stamp = snap && !snap.empty ? fmtTime(new Date(snap.generated_at)) : ''
    const range = this.maxOffset ? `${ascii ? 'Up/Down' : '↑/↓'} ${this.offset + 1}${ascii ? '-' : '–'}${Math.min(body.lines.length, this.offset + this.bodyRows)}/${body.lines.length}` : ''
    const updated = stamp ? `${t('Updated')} ${stamp}` : ''
    const keys = this.jump === undefined ? '? ' + t('Keys') : ''
    const compactStamp = [range, stamp].filter(Boolean).join(' · ')
    const fullStamp = [range, updated].filter(Boolean).join(' · ')
    const resultHint = ' · l ' + t('Last result')
    const last = !brief && keys && this.canReopen(state) && visibleWidth(keys + resultHint + compactStamp) + 2 <= width ? resultHint : ''
    const right = visibleWidth(keys + last + fullStamp) + 2 <= width ? fullStamp : compactStamp
    const gap = ' '.repeat(Math.max(2, width - visibleWidth(keys + last + right)))
    const footerLine = color(this.theme, 'accent', keys) + color(this.theme, 'muted', last + gap + right)
    const footerLines = [
      ...(showFooterRule ? [color(this.theme, 'borderMuted', horizontalRule(width, ascii))] : []),
      ...(controls ? [controls] : []), footerLine,
    ]
    return [...header.lines, ...page, ...footerLines].map(line => truncateToWidth(line, width, ell))
  }
}
