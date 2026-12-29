import { comparisonSummary } from '../../shared/comparison-summary.js'
import { costText } from '../../shared/statusline.js'
import { qualitySummary } from '../../shared/quality.js'
import { patternSections } from '../../shared/patterns.js'
import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent'
import { Key, isKeyRelease, isKeyRepeat, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from '@earendil-works/pi-tui'
import { autoFixId, fmtSecs as duration, fmtTime, issueLabel, statusIcon, watchLabel } from '../../hooks/lib/display.js'
import { timelineEntries, timelineNote } from '../../shared/timeline.js'
import { horizontalRule, lineGaugeParts, scrollbarColumn, sectionRule } from '../../shared/tui-widgets.js'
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
    private readonly title?: () => string,
    private readonly borderTone: ThemeColor = 'border',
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
    const fit = (line: string, available: number): string => {
      const clipped = truncateToWidth(line, available, ell)
      return clipped + ' '.repeat(Math.max(0, available - visibleWidth(clipped)))
    }
    if (width < 6 || height < 3) {
      const lines = this.child.render(width)
      return Array.from({ length: height }, (_, i) => fit(i === height - 1 ? color(this.theme, 'muted', this.footer) : lines[i] ?? '', width))
    }
    const edge = (value: string) => color(this.theme, this.borderTone, value)
    const horizontal = ascii ? '-' : '─', vertical = ascii ? '|' : '│'
    const contentWidth = width - 4
    const content = this.child.render(contentWidth)
    const heading = safeText(this.title?.() ?? '').replace(/\n/g, ' ').trim()
    let topBorder: string
    if (heading && width >= 18) {
      const topLabel = truncateToWidth(` ${heading} `, width - 6, ell)
      const rem = Math.max(0, width - 4 - visibleWidth(topLabel))
      topBorder = edge(`${ascii ? '+' : '╭'}${horizontal.repeat(2)}`) + color(this.theme, this.borderTone === 'warning' ? 'warning' : 'accent', topLabel) + edge(`${horizontal.repeat(rem)}${ascii ? '+' : '╮'}`)
    } else {
      topBorder = edge(`${ascii ? '+' : '╭'}${horizontal.repeat(width - 2)}${ascii ? '+' : '╮'}`)
    }
    const result = [topBorder]
    for (let i = 0; i < height - 2; i++) result.push(`${edge(vertical)} ${fit(content[i] ?? '', contentWidth)} ${edge(vertical)}`)
    const label = truncateToWidth(width >= visibleWidth(this.footer) + 4 ? ` ${this.footer} ` : this.footer, width - 2, ell)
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
/** Sanitize untrusted text for a single rendered terminal line (no control sequences or newlines). */
const inlineText = (value: unknown): string => safeText(value).replace(/\n/g, ' ')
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
    const ell = process.env.TERM === 'dumb' ? '~' : '…'
    for (const line of wrapTextWithAnsi(safeText(value), this.width)) this.lines.push(color(this.theme, name, truncateToWidth(line, this.width, ell)))
  }
  clip(value: unknown, name: ThemeColor = 'text'): void {
    const ell = process.env.TERM === 'dumb' ? '~' : '…'
    this.lines.push(color(this.theme, name, truncateToWidth(safeText(value).replace(/\n/g, ' '), this.width, ell)))
  }
  heading(value: string, badge = '', badgeTone: ThemeColor = 'muted'): void {
    if (this.lines.length && this.lines[this.lines.length - 1] !== '') this.lines.push('')
    const ascii = process.env.TERM === 'dumb'
    const cleanVal = inlineText(value)
    const cleanBadge = inlineText(badge)
    if (this.width < 28) { this.add(cleanVal, 'accent'); return }
    const full = sectionRule(cleanVal, this.width, cleanBadge, ascii)
    const rule = ascii ? '-' : '─'
    const leadPrefix = `${rule.repeat(2)} `
    const badgeSuffix = cleanBadge && full.endsWith(` ${cleanBadge} ${rule.repeat(2)}`) ? ` ${cleanBadge} ${rule.repeat(2)}` : ''
    const beforeSuffix = badgeSuffix ? full.slice(0, full.length - badgeSuffix.length) : full
    let ruleStart = beforeSuffix.length
    while (ruleStart > leadPrefix.length && beforeSuffix[ruleStart - 1] === rule) ruleStart--
    if (ruleStart >= beforeSuffix.length || ruleStart <= leadPrefix.length) { this.add(full, 'accent'); return }
    const leadPart = beforeSuffix.slice(0, ruleStart)
    const mid = beforeSuffix.slice(ruleStart)
    if (badgeSuffix) {
      this.lines.push(
        color(this.theme, 'accent', leadPart) +
        color(this.theme, 'borderMuted', mid) +
        color(this.theme, badgeTone, ` ${cleanBadge} `) +
        color(this.theme, 'borderMuted', rule.repeat(2)),
      )
      return
    }
    this.lines.push(color(this.theme, 'accent', leadPart) + color(this.theme, 'borderMuted', mid))
  }
  rule(toneName: ThemeColor = 'borderMuted'): void {
    this.lines.push(color(this.theme, toneName, horizontalRule(this.width, process.env.TERM === 'dumb')))
  }
}

function boldColor(theme: Theme, name: ThemeColor, text: string): string {
  if (process.env.NO_COLOR !== undefined || process.env.TERM === 'dumb') return text
  const maybeBold = (theme as { bold?: (s: string) => string }).bold
  const styled = typeof maybeBold === 'function' ? maybeBold(text) : text
  return color(theme, name, styled)
}

function gaugeText(ratio: number | null | undefined, width: number, shade: ThemeColor, theme: Theme): string {
  const parts = lineGaugeParts(ratio, width, process.env.TERM === 'dumb')
  return (parts.filled ? color(theme, shade, parts.filled) : '') + (parts.unfilled ? color(theme, 'borderMuted', parts.unfilled) : '')
}

function issueCallout(
  out: Lines,
  borderTone: ThemeColor,
  headline: string,
  bodyLines: { text: string; tone?: ThemeColor; raw?: string }[],
  footer: string,
): void {
  const ascii = process.env.TERM === 'dumb'
  const ell = ascii ? '~' : '…'
  if (out.width < 40 || ascii) {
    out.add(headline, borderTone)
    for (const row of bodyLines) {
      if (row.raw) out.lines.push(truncateToWidth(row.raw, out.width, ell))
      else out.add(row.text, row.tone ?? 'text')
    }
    if (footer) out.clip(footer, 'accent')
    return
  }
  const inner = out.width - 4
  const edge = (s: string) => color(out.theme, borderTone, s)
  const titleLabel = truncateToWidth(` ${inlineText(headline)} `, Math.max(4, out.width - 5), ell)
  const topRem = Math.max(0, out.width - 3 - visibleWidth(titleLabel))
  out.lines.push(edge('╭─') + boldColor(out.theme, borderTone, titleLabel) + edge('─'.repeat(topRem) + '╮'))
  for (const row of bodyLines) {
    if (row.raw) {
      const clipped = truncateToWidth(row.raw.replace(/\n/g, ' '), inner, ell)
      const pad = ' '.repeat(Math.max(0, inner - visibleWidth(clipped)))
      out.lines.push(edge('│') + ' ' + clipped + pad + ' ' + edge('│'))
      continue
    }
    for (const wrapped of wrapTextWithAnsi(safeText(row.text), inner)) {
      const clipped = truncateToWidth(wrapped, inner, ell)
      const pad = ' '.repeat(Math.max(0, inner - visibleWidth(clipped)))
      out.lines.push(edge('│') + ' ' + color(out.theme, row.tone ?? 'text', clipped) + pad + ' ' + edge('│'))
    }
  }
  if (footer) {
    const footLabel = truncateToWidth(` ${inlineText(footer)} `, Math.max(4, out.width - 5), ell)
    const botRem = Math.max(0, out.width - 3 - visibleWidth(footLabel))
    out.lines.push(edge('╰─') + color(out.theme, 'accent', footLabel) + edge('─'.repeat(botRem) + '╯'))
  } else {
    out.lines.push(edge('╰' + '─'.repeat(out.width - 2) + '╯'))
  }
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
  const cell = out.width >= 76 ? (pairs.length <= 6 ? 3 : 4) : out.width >= 40 ? 3 : out.width >= 25 ? 2 : 1
  const ascii = process.env.TERM === 'dumb'
  const ell = ascii ? '~' : '…'
  const showDividers = !compactMode && cell >= 2 && out.width >= 56
  const gapStr = showDividers ? (ascii ? ' | ' : ' │ ') : '  '
  const gapW = showDividers ? 3 : 2
  const cellWidth = Math.max(1, Math.floor((out.width - (cell - 1) * gapW) / cell))
  const sep = showDividers ? color(out.theme, 'borderMuted', gapStr) : gapStr
  for (let i = 0; i < pairs.length; i += cell) {
    const row = pairs.slice(i, i + cell).map(([label, value, shade]) => {
      const plain = truncateToWidth(`${label} ${value}`, cellWidth, ell)
      const pad = ' '.repeat(Math.max(0, cellWidth - visibleWidth(plain)))
      if (!plain.startsWith(label + ' ')) return color(out.theme, shade, plain) + pad
      return color(out.theme, 'muted', label) + ' ' + boldColor(out.theme, shade, plain.slice(label.length + 1)) + pad
    }).join(sep)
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
  const items = ([
    ['Tokens/step', totals, 'success'], ['Step time', snap.series.durations.seconds, 'warning'], ['Context', snap.series.context.occupancy, 'accent'],
  ] as const).map(([label, values, shade]) => {
    const observed = values.filter(number)
    const scale = label === 'Context' ? snap.context.window : undefined
    const maximum = observed.length ? ` max ${label === 'Step time' ? duration(Math.max(...observed)) : compact(Math.max(...observed))}` : ''
    return { label, values, shade, observed, scale, maximum }
  })
  const maxStatW = Math.max(0, ...items.map(it => visibleWidth(it.maximum)))
  const ell = process.env.TERM === 'dumb' ? '~' : '…'
  for (const { label, values, shade, observed, scale, maximum } of items) {
    if (out.width >= 36) {
      const prefix = label.padEnd(12)
      const plotW = Math.max(1, out.width - visibleWidth(prefix) - maxStatW)
      const spark = truncateToWidth(sparkline(values, plotW, scale), plotW, ell)
      const sparkTone: ThemeColor = observed.length ? shade : 'muted'
      const padSpark = ' '.repeat(Math.max(0, plotW - visibleWidth(spark)))
      out.lines.push(color(out.theme, 'muted', prefix) + color(out.theme, sparkTone, spark) + padSpark + color(out.theme, 'muted', maximum.padStart(maxStatW)))
    } else {
      out.clip(`${label}${maximum}`, 'muted')
      out.clip(sparkline(values, out.width, scale), observed.length ? shade : 'muted')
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
    const totalIssues = snap.counts.issues ?? snap.issues.length
    out.heading('Top issues')
    if (top) {
      const isErr = top.kind === 'error'
      const bodyRows: { text: string; tone?: ThemeColor }[] = []
      if (top.suggestion || top.why) bodyRows.push({ text: 'Next: ' + (top.suggestion || top.why) })
      else if (top.detail) bodyRows.push({ text: top.detail, tone: 'muted' })
      else if (top.evidence) bodyRows.push({ text: top.evidence, tone: 'muted' })
      const foot = quantity(totalIssues, 'issue') + ' · 3 All' + (top.steps.length ? ' · e Evidence' : '') + ' · i Ask AI' + (live && autoFixId(top) ? ' · a Preview fix' : '')
      issueCallout(out, isErr ? 'error' : 'warning', (isErr ? '× ' : '! ') + issueLabel(top, 0, live), bodyRows, foot)
    } else out.add(unavailable(snap, 'issues') ? 'Issues unavailable. Evidence was not recorded.' : '✓ No observed issues.', unavailable(snap, 'issues') ? 'muted' : 'success')
    out.lines.push('')
  }
  metrics(snap, out, compactMode)
  if (!compactMode && snap.health.length) {
    out.heading('Health')
    const ascii = process.env.TERM === 'dumb'
    const ell = ascii ? '~' : '…'
    for (const row of snap.health) {
      const metric = row.metric.replaceAll('_', ' ').toLowerCase()
      // An incomplete success rate must not hide failures we did observe.
      if (metric === 'errors' && snap.tools.unknown && number(snap.tools.failed)) {
        out.clip(snap.tools.failed ? '× ' + quantity(snap.tools.failed, 'observed failure') : '— No failures observed',
          snap.tools.failed ? 'error' : 'muted')
        continue
      }
      const label = inlineText(metric.charAt(0).toUpperCase() + metric.slice(1))
      const rawVal = inlineText(row.label)
      const shade = !rawVal || ['?', 'N/A', '—'].includes(rawVal) ? 'muted' : tone(row.status)
      const text = `${statusIcon(shade)} ${label}: ${shade === 'muted' ? '—' : rawVal}`
      const pctMatch = shade !== 'muted' && out.width >= 48 ? /^([\d.]+)%$/.exec(rawVal.trim()) : null
      if (pctMatch) {
        const barW = Math.min(14, Math.max(8, out.width - 36))
        const left = color(out.theme, shade, truncateToWidth(text, Math.max(10, out.width - barW - 2), ell))
        const pad = ' '.repeat(Math.max(2, out.width - visibleWidth(left) - barW))
        out.lines.push(left + pad + gaugeText(Number(pctMatch[1]) / 100, barW, shade, out.theme))
      } else if (shade !== 'muted' && row.detail && out.width >= 64) {
        const leftPlain = truncateToWidth(text, Math.max(10, Math.floor(out.width * 0.45)), ell)
        const avail = out.width - visibleWidth(leftPlain) - 3
        if (avail >= 12) {
          out.lines.push(color(out.theme, shade, leftPlain) + color(out.theme, 'muted', ' · ' + truncateToWidth(inlineText(row.detail), avail, ell)))
        } else {
          out.clip(text, shade)
        }
      } else {
        out.clip(text, shade)
      }
    }
  }
  quality(snap, out, !compactMode && canView)
  if (compactMode) {
    if (top) out.clip((top.kind === 'error' ? '× ' : '! ') + top.title, top.kind === 'error' ? 'error' : 'warning')
    out.clip(quantity(snap.counts.issues ?? snap.issues.length, 'issue') + ' · /obs pane', 'muted')
  }
  if (!compactMode) {
    trends(snap, out)
    if (snap.phases.length > 1) {
      const sorted = [...snap.phases].sort((a, b) => a.start - b.start)
      const arrow = process.env.TERM === 'dumb' ? ' -> ' : ' → '
      const mark = process.env.TERM === 'dumb' ? '> ' : '▸ '
      const crumb = sorted.map((p, i) => (i === sorted.length - 1 ? mark : '') + safeText(p.name)).join(arrow)
      out.clip(`Phases: ${crumb}`, 'muted')
    } else {
      const phase = snap.phases.reduce<Snapshot['phases'][number] | undefined>((a, b) => !a || b.end >= a.end ? b : a, undefined)
      if (phase) out.add(`Latest phase: ${phase.name}`, 'muted')
    }
  }
}

/** The optional editor widget stays compact; detailed diagnostics live in the pane. */
export function renderOverview(snapshot: Snapshot | EmptySnapshot | undefined, width: number, theme: Theme): string[] {
  if (width <= 0) return []
  const cols = Math.floor(width)
  const out = new Lines(cols, theme)
  const ascii = process.env.TERM === 'dumb'
  if (cols >= 44) out.lines.push(color(theme, 'accent', sectionRule('TrajViz', cols, '/obs pane · /obs dashboard', ascii)))
  else out.clip('TrajViz · /obs pane · /obs dashboard', 'accent')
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
  out.heading('Tool calls', quantity(snap.tools.calls, 'call'))
  out.add(`${quantity(snap.tools.calls, 'call')} · Tool success ${pct(snap.tools.success_rate)} · ${failures(snap.tools.failed, snap.tools.unknown)}`)
  const maximum = Math.max(1, ...snap.tools.by_tool.map(row => row.calls))
  const totalCalls = Math.max(1, snap.tools.calls || snap.tools.by_tool.reduce((s, r) => s + r.calls, 0))
  const barWidth = Math.max(1, Math.min(24, Math.floor(out.width / 3)))
  for (const row of snap.tools.by_tool) {
    const shade = row.errors ? 'error' : row.unknown || row.errors === null ? 'muted' : 'success'
    out.add(`${statusIcon(shade)} ${row.tool} · ${quantity(row.calls, 'call')}${row.errors || row.errors === null || row.unknown ? ` · ${failures(row.errors, row.unknown)}` : ''}`, shade)
    const share = Math.round((row.calls / totalCalls) * 100)
    const barRow = (out.width >= barWidth + 8 ? '  ' : '') + gaugeText(row.calls / maximum, barWidth, shade, out.theme) + (out.width >= barWidth + 8 ? color(out.theme, 'muted', ` ${share}%`) : '')
    out.lines.push(barRow)
  }
  if (!snap.tools.by_tool.length) out.add('No tool calls recorded.', 'muted')
  out.heading('Files', !unavailable(snap, 'file_interactions') ? quantity(snap.files.unique, 'file') : '')
  if (unavailable(snap, 'file_interactions')) out.add('Unavailable: tool inputs were not recorded.', 'muted')
  else {
    if (snap.availability?.file_interactions?.status === 'partial') out.add('Partial evidence: counts reflect recorded activity.', 'warning')
    out.add(`${quantity(snap.files.unique, 'file')} · ${quantity(snap.files.reads, 'read')} · ${quantity(snap.files.writes, 'write')} · ${quantity(snap.files.searches, 'search', 'searches')}`)
    const ell = process.env.TERM === 'dumb' ? '~' : '…'
    for (const file of snap.files.top) {
      const counts = ` ${quantity(file.reads, 'read')} · ${quantity(file.writes, 'write')}`
      const nameW = Math.max(8, out.width - visibleWidth(counts) - 1)
      out.lines.push(color(out.theme, 'text', truncateToWidth(inlineText(file.file), nameW, ell)) + color(out.theme, 'muted', ':' + counts))
    }
  }
  out.heading('Skills', snap.skills.length ? quantity(snap.skills.length, 'skill') : '')
  for (const skill of snap.skills) out.add(`${skill.skill} · ${quantity(skill.calls, 'call')}`)
  if (!snap.skills.length) out.add(unavailable(snap, 'skill_calls') ? 'Unavailable: tool inputs were not recorded.' : 'No skill calls recorded.', 'muted')
}

function issues(snap: Snapshot, out: Lines, selected: number, citation: number, live: boolean, canStep = false): void {
  const totalCount = snap.counts.issues ?? snap.issues.length
  out.heading('Issues', totalCount ? `${selected + 1}/${snap.issues.length}` : '', totalCount ? 'warning' : 'muted')
  if (!snap.issues.length) out.add(unavailable(snap, 'issues') ? 'Unavailable: required evidence was not recorded.' : '✓ No observed issues.', unavailable(snap, 'issues') ? 'muted' : 'success')
  const issue = snap.issues[selected]
  if (issue) {
    const step = issue.steps[citation]
    const fix = live && autoFixId(issue) ? 'a Preview fix' : ''
    const parts = [
      snap.issues.length > 1 ? `j/k Browse ${selected + 1}/${snap.issues.length}` : '',
      fix,
      step === undefined ? '' : (issue.steps.length > 1 ? `[/] Step ${step} · e Inspect` : `Step ${step} · e Inspect`),
      'i Ask AI',
    ].filter(Boolean)
    const navBar = parts.join(' · ')
    const isErr = issue.kind === 'error'
    const stepsLine = (() => {
      if (!issue.steps.length) return color(out.theme, 'muted', 'Steps: —')
      const ascii = process.env.TERM === 'dumb'
      const maxVisible = 8
      const total = issue.steps.length
      const start = total <= maxVisible ? 0 : Math.min(Math.max(0, citation - Math.floor(maxVisible / 2)), total - maxVisible)
      const end = Math.min(total, start + maxVisible)
      const items = issue.steps.slice(start, end).map((s, offset) => {
        const idx = start + offset
        return idx === citation && total > 1 ? boldColor(out.theme, 'accent', `[${s}]`) : color(out.theme, 'muted', String(s))
      })
      const lead = start > 0 ? color(out.theme, 'muted', (ascii ? '... ' : '… ')) : ''
      const tail = end < total ? color(out.theme, 'muted', (ascii ? ' ...' : ' …')) : ''
      return color(out.theme, 'muted', 'Steps: ') + lead + items.join(color(out.theme, 'muted', ', ')) + tail
    })()
    const bodyRows: { text: string; tone?: ThemeColor; raw?: string }[] = [
      { text: navBar, tone: 'accent' },
      { text: `Steps: ${issue.steps.join(', ') || '—'}`, raw: stepsLine },
    ]
    if (issue.evidence) bodyRows.push({ text: issue.evidence, tone: 'muted' })
    if (issue.detail) bodyRows.push({ text: issue.detail })
    if (issue.suggestion) bodyRows.push({ text: 'Suggestion: ' + issue.suggestion, tone: 'success' })
    else if (issue.why) bodyRows.push({ text: `Suggestion: ${issue.why}`, tone: 'success' })
    issueCallout(out, isErr ? 'error' : 'warning', (isErr ? '× ' : '! ') + issueLabel(issue, selected, live), bodyRows, '')
  }
  if (snap.issues.length > 1) {
    out.heading('Other issues')
    for (let i = 0; i < snap.issues.length; i++) {
      if (i === selected) continue
      const row = snap.issues[i]!
      out.clip(`· ${row.kind === 'error' ? '×' : '!'} ${issueLabel(row, i, live)}`, row.kind === 'error' ? 'error' : 'muted')
    }
  }
  const omitted = (snap.counts.issues ?? snap.issues.length) - snap.issues.length
  if (omitted > 0) out.add(`${quantity(omitted, 'more issue')} · open Dashboard for the complete list.`, 'muted')
  out.heading('Bottlenecks', canStep && snap.bottlenecks.length ? 'g Go to step' : '', 'accent')
  if (!snap.bottlenecks.length) out.add(unavailable(snap, 'bottlenecks') ? 'Unavailable: timing evidence is incomplete.' : 'No bottlenecks detected.', 'muted')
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

function patterns(snap: Snapshot, out: Lines, canInspect: boolean, canView = false): void {
  for (const section of patternSections(snap)) {
    out.heading(section.title)
    for (const line of section.lines) {
      const shade: ThemeColor = line.startsWith('→ ') ? 'success' : (canView && section.actions?.length && line.includes('/obs view ')) ? 'muted' : 'text'
      out.add(line, shade)
    }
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
  out.heading('Agents', snap.agents.length ? quantity(snap.agents.length, 'agent') : '')
  if (!snap.agents.length) out.add('No agent activity recorded.', 'muted')
  const ascii = process.env.TERM === 'dumb'
  const bullet = ascii ? '* ' : '● '
  for (const [idx, agent] of snap.agents.entries()) {
    if (idx > 0) out.lines.push('')
    out.lines.push(boldColor(out.theme, 'accent', truncateToWidth(bullet + inlineText(`${agent.label}${agent.type ? ` (${agent.type})` : ''}`), out.width, ascii ? '~' : '…')))
    const extra = [
      number(agent.cache_pct) ? `cache ${pct(agent.cache_pct)}` : '',
      number(agent.gen_tps) ? `${agent.gen_tps.toFixed(1)} tok/s` : '',
    ].filter(Boolean).join(' · ')
    out.add(`  ${quantity(agent.steps, 'step')} · ${quantity(agent.tokens, 'token')} · ${quantity(agent.tool_calls, 'tool')} · ${duration(agent.duration_s)}${extra ? ' · ' + extra : ''}`)
    const failed = agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors
    if (failed !== 0 || agent.unknown_outcomes) {
      const shade = failed ? 'error' : 'muted'
      out.add('  ' + statusIcon(shade) + ' ' + failures(failed, agent.unknown_outcomes), shade)
    }
    if (number(agent.spawned_by_step)) out.add(`  Spawned at step #${agent.spawned_by_step}${canInspect ? ' · g Go to step' : ''}`, 'accent')
    if (agent.description) out.add('  ' + agent.description, 'muted')
  }
  if (snap.swimlane.lanes.length) {
    out.heading('Activity by step', snap.swimlane.total_steps ? `${snap.swimlane.total_steps} steps` : '')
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
        const hit = lane.segments.some(segment => segment.start < (i + 1) / plotW * count && segment.end >= i / plotW * count)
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
      const startLbl = 'Step 1', endLbl = `Step ${count}`
      const scalePad = ' '.repeat(Math.max(1, plotW - startLbl.length - endLbl.length))
      out.lines.push((inlineLabel ? ' '.repeat(labelW + 2) : '') + color(out.theme, 'muted', startLbl + scalePad + endLbl))
    }
    out.add(canView ? 's Agent swimlane · open Dashboard for the full workflow.' : 'Recorded step activity; open Dashboard for the full workflow.', canView ? 'accent' : 'muted')
  }
}

function context(snap: Snapshot, out: Lines): void {
  out.heading('Context window')
  const ctxPct = number(snap.context.current_pct) ? snap.context.current_pct : number(snap.context.peak_pct) ? snap.context.peak_pct : null
  const ctxShade: ThemeColor = ctxPct !== null && ctxPct > 85 ? 'error' : ctxPct !== null && ctxPct > 70 ? 'warning' : 'accent'
  out.add(`Current ${pct(snap.context.current_pct)} · peak ${pct(snap.context.peak_pct)}`)
  if (ctxPct !== null && out.width >= 24) {
    const barW = Math.min(36, out.width - 8)
    out.lines.push(gaugeText(ctxPct / 100, barW, ctxShade, out.theme) + ' ' + boldColor(out.theme, ctxShade, pct(ctxPct)))
  }
  const { current_occupancy, peak_occupancy, window } = snap.context
  const showPeak = !number(current_occupancy) && number(peak_occupancy) && number(window)
  out.add(`${showPeak ? 'Peak ' + measured(peak_occupancy) : measured(current_occupancy)} of ${measured(window)} tokens`)
  out.add(`Window source: ${snap.context.window_source}`, 'muted')
  if (snap.context.window_note) out.add(snap.context.window_note, 'muted')
  out.add(`${quantity(snap.context.compaction_count, 'compaction')} · largest drop ${compact(snap.context.largest_drop)}`)
  out.clip('Occupancy (earlier → later)', 'muted')
  out.clip(sparkline(snap.series.context.occupancy, out.width, snap.context.window), 'accent')
  if (snap.series.context.compactions.length) out.add(`Compactions at turns: ${snap.series.context.compactions.join(', ')}`, 'warning')
  out.heading('Token use')
  const totalTok = number(snap.tokens.total) && snap.tokens.total > 0 ? snap.tokens.total : 0
  const showMini = totalTok > 0 && out.width >= 44
  for (const [key, value] of Object.entries(snap.tokens)) {
    const base = `${inlineText(key.replaceAll('_', ' '))}: ${measured(value)}`
    if (showMini && key !== 'total' && number(value)) {
      const share = Math.round((value / totalTok) * 100)
      const right = `${gaugeText(value / totalTok, 10, 'accent', out.theme)} ${color(out.theme, 'muted', String(share).padStart(3) + '%')}`
      const rightW = 15
      const left = color(out.theme, 'text', truncateToWidth(base, Math.max(10, out.width - rightW - 2), process.env.TERM === 'dumb' ? '~' : '…'))
      const pad = ' '.repeat(Math.max(2, out.width - visibleWidth(left) - rightW))
      out.lines.push(left + pad + right)
    } else {
      out.add(base)
    }
  }
  quality(snap, out)
}

function timeline(snap: Snapshot, out: Lines, errorsOnly: boolean): void {
  const rows = timelineEntries(snap, errorsOnly, out.width)
  out.heading(errorsOnly ? 'Errors only' : 'Recent steps', rows.length ? quantity(rows.length, 'step') : '')
  out.add((errorsOnly ? 'e Show all' : 'e Errors only') + ' · g Go to step · d Full workflow', 'accent')
  if (!rows.length) out.add(errorsOnly ? 'No recorded errors in these steps.' : 'No timeline steps yet.', errorsOnly ? 'success' : 'muted')
  const note = timelineNote(snap, errorsOnly)
  if (note) out.add(note, 'muted')
  const ascii = process.env.TERM === 'dumb'
  const ell = ascii ? '~' : '…'
  const pipe = ascii ? '  | ' : '  │ '
  let sawTurn = false
  for (const row of rows) {
    if (row.earlier) out.lines.push(color(out.theme, 'muted', out.width >= 28 ? sectionRule('Earlier findings', out.width, '', ascii) : 'Earlier findings'))
    if (row.divider) {
      if (sawTurn) out.lines.push('')
      sawTurn = true
      const div = ascii ? row.divider.replaceAll('─', '-') : row.divider
      const rem = Math.max(0, out.width - visibleWidth(div))
      out.lines.push(color(out.theme, 'accent', div) + (rem >= 2 ? color(out.theme, 'borderMuted', horizontalRule(rem, ascii)) : ''))
    }
    out.add(row.header, row.failed ? 'error' : row.unknown ? 'muted' : 'text')
    if (row.preview) {
      const text = truncateToWidth(safeText(row.preview).replace(/\n/g, ' '), Math.max(1, out.width - 4), ell)
      out.lines.push(color(out.theme, row.failed ? 'error' : 'borderMuted', pipe) + color(out.theme, 'muted', text))
    }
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
      const currentSnap = this.state().snapshot
      if (!currentSnap || currentSnap.empty) return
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
    const ascii = process.env.TERM === 'dumb'
    const ell = ascii ? '~' : '…'
    const header = new Lines(width, this.theme)
    const watch = state.watch && state.watchPaused ? 'Watch: Paused' : watchLabel(state.watch)
    const caret = '▸ '
    const title = caret + (tab + 1) + ' ' + TABS[tab]
    const full = this.expanded ? 'f Restore' : 'f Expand'
    const snap = state.snapshot
    const issueCount = snap && !snap.empty ? (snap.counts.issues ?? snap.issues.length) : 0
    let controlsLine: string | undefined
    if (this.controlsHidden) {
      header.clip(title + ' · z Show controls · ' + full + ' · x Close', 'accent')
    } else {
      const renderTabs = (withBadge: boolean, gap: string) => TABS.map((name, i) => {
        const badge = withBadge && i === 2 && issueCount > 0 ? ` (${issueCount})` : ''
        const label = i === tab ? `${title}${badge}` : `${i + 1} ${name}${badge}`
        const shade: ThemeColor = i === tab ? 'accent' : (i === 2 && issueCount > 0 ? 'warning' : 'muted')
        return i === tab ? boldColor(this.theme, shade, label) : color(this.theme, shade, label)
      }).join(gap)
      const candidates = [
        renderTabs(true, '  '),
        renderTabs(true, ' '),
        renderTabs(false, '  '),
        renderTabs(false, ' '),
      ]
      const tabs = candidates.find(line => visibleWidth(line) <= width)
      if (tabs) header.lines.push(tabs)
      else if (width < 48) header.clip(title + ' · 1–7 Tabs · ' + (this.expanded ? 'f Less' : 'f Full') + ' · z Hide', 'accent')
      else header.clip(title + ' · 1–7 Tabs · ' + full + ' · z Focus', 'accent')
      const controls = tabs ? ' · ' + full + ' · z Focus' : ''
      const ctrlText = width < 48
        ? 'r Sync · w ' + (state.watch ? (state.watchPaused ? 'Paused' : 'On') : 'Off') + ' · d Web · x Close'
        : 'r Refresh · w ' + watch + ' · d Dashboard' + controls + ' · x Close'
      controlsLine = color(this.theme, 'muted', truncateToWidth(ctrlText, width, ell))
      header.lines.push(controlsLine)
    }
    if (state.watchPaused) header.clip('0 Live · Saved session · ' + (state.snapshot && !state.snapshot.empty ? state.snapshot.transcript.session_id : ''), 'warning')
    if (this.jump !== undefined) header.clip('Step ' + this.jump + '_ · Enter inspect · Esc cancel', 'accent')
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
      const statusText = state.setup || (state.refreshing && !state.busy ? 'Refreshing session…' : 'Analyzing session…')
      const m = /\((\d+)\s*\/\s*(\d+)\)/.exec(statusText)
      const fullLine = '⏳ ' + inlineText(statusText)
      if (m && Number(m[2]) > 0 && visibleWidth(fullLine) + 9 <= width) {
        header.lines.push(color(this.theme, 'accent', fullLine) + ' ' + gaugeText(Number(m[1]) / Number(m[2]), 8, 'accent', this.theme))
      } else {
        header.add('⏳ ' + statusText, 'accent')
        if (m && Number(m[2]) > 0 && width >= 20) {
          header.lines.push(gaugeText(Number(m[1]) / Number(m[2]), Math.min(20, width), 'accent', this.theme))
        }
      }
    }
    if (state.error) {
      const bar = color(this.theme, 'error', ascii ? '| ' : '┃ ')
      const errW = Math.max(1, width - 2)
      for (const line of wrapTextWithAnsi(safeText(`× Unable to refresh: ${state.error}`), errW)) {
        header.lines.push(bar + color(this.theme, 'error', truncateToWidth(line, errW, ell)))
      }
      header.lines.push(bar + color(this.theme, 'muted', truncateToWidth(state.snapshot ? 'Showing the last snapshot. Press r to retry.' : 'Press r to retry, or x to close.', errW, ell)))
    } else if (state.commandError) {
      const bar = color(this.theme, 'error', ascii ? '| ' : '┃ ')
      const errW = Math.max(1, width - 2)
      for (const line of wrapTextWithAnsi(safeText(`× Command failed: ${state.commandError}`), errW)) {
        header.lines.push(bar + color(this.theme, 'error', truncateToWidth(line, errW, ell)))
      }
    }
    if (state.dashboardUrl) header.add(`Dashboard: ${state.dashboardUrl} · c Copy URL`, 'accent')
    const requested = this.options.rows?.() ?? Math.max(12, (process.stdout.rows || 28) - 4)
    const rows = Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : 24)
    const showChromeRules = rows >= 10 && width >= 20
    if (showChromeRules) header.rule('borderMuted')
    const renderBody = (bodyWidth: number): Lines => {
      const out = new Lines(bodyWidth, this.theme)
      if (!snap || snap.empty) {
        if (state.setup) out.add('You can close this pane while setup continues.', 'muted')
        else if (!state.busy && !state.error) out.add(snap?.empty ? snap.reason : 'No snapshot yet. Press r, or start a turn.', 'muted')
      } else {
        if (tab === 0) overview(snap, out, false, !state.watchPaused, !!this.actions.view)
        else if (tab === 1) tools(snap, out)
        else if (tab === 2) {
          if (!snap.issues[this.issueIndex]) this.issueIndex = 0
          if (snap.issues[this.issueIndex]?.steps[this.citation] === undefined) this.citation = 0
          issues(snap, out, this.issueIndex, this.citation, !state.watchPaused, !!this.actions.step)
        }
        else if (tab === 3) patterns(snap, out, !!this.actions.step, !!this.actions.view)
        else if (tab === 4) agents(snap, out, !!this.actions.step, !!this.actions.view)
        else if (tab === 5) context(snap, out)
        else timeline(snap, out, this.errorsOnly)
        if (snap.trajviz.warnings.length) {
          out.heading('Capture notes')
          for (const warning of snap.trajviz.warnings) out.add(warning, 'warning')
        }
      }
      return out
    }
    // A very short terminal still gets a close hint and at least one body line.
    if (rows === 1) return [color(this.theme, 'muted', truncateToWidth('TrajViz · x close', width, ell))]
    let body = renderBody(width)
    if (rows === 2) return [body.lines[0] ?? header.lines[0]!, color(this.theme, 'muted', truncateToWidth('x close', width, ell))]
    const footerRows = showChromeRules ? 2 : 1
    const maxHeader = Math.max(1, rows - footerRows - 1)
    if (header.lines.length > maxHeader && controlsLine) {
      const ctrlIdx = header.lines.indexOf(controlsLine)
      if (ctrlIdx >= 0) header.lines.splice(ctrlIdx, 1)
    }
    if (header.lines.length > maxHeader) header.lines.splice(maxHeader)
    this.bodyRows = Math.max(1, rows - header.lines.length - footerRows)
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
    const last = this.actions.last ? 'l Last result' : ''
    const range = this.maxOffset ? `↑/↓ ${this.offset + 1}–${Math.min(body.lines.length, this.offset + this.bodyRows)}/${body.lines.length}` : ''
    const updated = stamp ? `Updated ${stamp}` : ''
    const right = [range, updated].filter(Boolean).join(' · ')
    let footerLine: string
    if (last && right && visibleWidth(last) + visibleWidth(right) + 2 <= width) {
      const gap = ' '.repeat(width - visibleWidth(last) - visibleWidth(right))
      footerLine = color(this.theme, 'accent', last) + gap + color(this.theme, 'muted', right)
    } else {
      const combined = [last, right].filter(Boolean).join(' · ') || 'r Refresh · 1–7 Tabs'
      footerLine = color(this.theme, 'muted', truncateToWidth(combined, width, ell))
    }
    const footerLines = showChromeRules
      ? [color(this.theme, 'borderMuted', horizontalRule(width, ascii)), footerLine]
      : [footerLine]
    return [...header.lines, ...page, ...footerLines].map(line => truncateToWidth(line, width, ell))
  }
}
