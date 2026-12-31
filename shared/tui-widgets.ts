import { tr, type Language } from './language.js'
import { fmtCompact, fmtInt, fmtPct, fmtSecs, sumMeasured, UNKNOWN } from '../hooks/lib/display.js'
import type { Snapshot } from '../types/index.js'
// Ratatui-inspired terminal primitives shared across Claude Code, OpenCode, Pi, and DevEco.
// Pure string helpers with grapheme-safe width bounds and TERM=dumb / NO_COLOR fallbacks.

export type GaugeParts = { filled: string; unfilled: string }

export const PANE_TABS = ['Overview', 'Tools', 'Issues', 'Patterns', 'Agents', 'Context', 'Timeline'] as const
const SHORT_TABS = ['Main', 'Tools', 'Issues', 'Pat', 'Agt', 'Ctx', 'Log']
const SHORT_ZH = ['概览', '工具', '问题', '模式', '代理', '窗口', '时序']

/** Hosts reserve their own cells for hotkeys, the active marker and gaps.
 * Prefer a readable current tab to a row of clipped names on small screens. */
export function paneTabs(width: number, active: number, language?: Language, chrome = 21): string[] {
  const room = Math.max(0, safeCols(width, 0) - safeCols(chrome, 0))
  const zh = language === 'zh-CN'
  const full = PANE_TABS.map(name => tr(language, name))
  const compact = zh ? SHORT_ZH : SHORT_TABS
  const index = Number.isInteger(active) && active >= 0 && active < full.length ? active : 0
  const fits = (names: string[]) => cellWidth(names.join('')) <= room
  if ((zh ? width >= 64 : width >= 76) && fits(full)) return full
  if (fits(compact)) return [...compact]
  const initials = zh ? ['览', '工', '问', '模', '代', '窗', '时'] : ['O', 'T', 'I', 'P', 'A', 'C', 'L']
  const labels = fits(initials) ? initials : full.map(() => '')
  const free = room - cellWidth(labels.join('')) + cellWidth(labels[index]!)
  const name = width >= 48 && cellWidth(full[index]!) <= free ? full[index]! : compact[index]!
  if (cellWidth(name) <= free) labels[index] = name
  return labels
}

/** Keep small non-zero readings visible and avoid rounding a partial success to 100%. */
export function panePercent(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value < 0) return fmtPct(null)
  if (value >= 99.95 && value < 100) return '>99.9%'
  return fmtPct(value, value >= 1 ? 1 : 0).replace(/\.0%$/, '%')
}

function readingTone(row: Snapshot['health'][number] | undefined): 'success' | 'warning' | 'error' | undefined {
  if (!row || /^(?:n\/a|unknown|unavailable|—|\?)?$/i.test(row.label.trim())) return
  switch (row.status.toLowerCase()) {
    case 'good': case 'ok': case 'pass': return 'success'
    case 'warn': case 'warning': return 'warning'
    case 'bad': case 'error': case 'fail': case 'critical': return 'error'
  }
}

/** A newer host measurement must not inherit a stale context warning. */
export function contextTone(snap: Pick<Snapshot, 'health' | 'context'>, fill: number | null | undefined) {
  if (fill == null || !Number.isFinite(fill) || fill !== snap.context.current_pct) return
  return readingTone(snap.health.find(item => /^context(?:[ _]?(?:usage|pressure))?$/i.test(item.metric)))
}

/** Tool outcomes are measured directly. The cache-efficiency verdict is
 * a per-step measure and cannot be replaced by the overall cache-read ratio. */
export function sessionReadings({ tools, tokens, health }: Pick<Snapshot, 'health' | 'tools' | 'tokens'>) {
  const row = health.find(item => /^cache[ _]?efficiency$/i.test(item.metric))
  const observed = sumMeasured([tokens.input, tokens.cache_read, tokens.cache_write])
  const match = row && observed && observed > 0 ? /^(\d+(?:\.\d+)?)%$/.exec(row.label.trim()) : null
  const cacheTone = match ? readingTone(row) : undefined
  const cache = match && cacheTone ? panePercent(Number(match[1])) : undefined
  const success = tools.calls > 0 && tools.failed != null && !tools.unknown ? panePercent(tools.success_rate) : UNKNOWN
  const toolTone = success === UNKNOWN ? undefined : readingTone(health.find(item => /^tool[ _]?success$/i.test(item.metric)))
  return { cache, cacheTone, success, toolTone }
}

export function failureBadge(failed: number | null, language?: Language, ascii = false): string {
  if (failed == null || !Number.isSafeInteger(failed) || failed < 0) return ''
  const mark = failed ? ascii ? 'x ' : '× ' : ''
  return mark + (language === 'zh-CN' ? '失败 ' + fmtInt(failed) : fmtInt(failed) + ' failed')
}

export function activityDirection(language?: Language, ascii = false): string {
  return language === 'zh-CN' ? '从早到晚' : ascii ? 'earlier > later' : 'earlier → later'
}

type ActivityRow = { kind: 'time' | 'tokens'; label: string; chart: string; peak: string; step: number }

/** Compute the same peak steps for terminal charts and Desktop shortcuts.
 * Reading these values must not depend on terminal layout or Intl.Segmenter. */
export function activitySeries(snap: Pick<Snapshot, 'series'>, width: number, ascii = false, language?: Language) {
  if (!snap.series) return
  const { tokens, durations } = snap.series
  const rows = []
  let first = Infinity, last = -1
  for (const kind of ['time', 'tokens'] as const) {
    const steps = kind === 'time' ? durations.steps : tokens.steps
    const samples = []
    let max = -1, step = -1
    for (const [i, id] of steps.entries()) {
      const value = kind === 'time' ? durations.seconds[i]
        : sumMeasured([tokens.fresh[i], tokens.cache_read[i], tokens.cache_write[i], tokens.output[i]])
      if (!Number.isSafeInteger(id) || id < 0 || value == null || !Number.isFinite(value) || value < 0) continue
      samples.push({ id, value })
      if (value > max) { max = value; step = id }
    }
    if (samples.length < 2 || max <= 0) continue
    for (const point of samples) {
      first = Math.min(first, point.id)
      last = Math.max(last, point.id)
    }
    const label = kind === 'time' ? (width < 42 ? 'Time' : 'Step time') : (width < 42 ? 'Tokens' : 'Tokens/step')
    const value = kind === 'time' ? (max < 0.05 ? '<0.1s' : fmtSecs(max)) : fmtCompact(max)
    const peak = width < 32 ? (language === 'zh-CN' ? '峰值 ' : 'max ') + value + ' #' + step
      : language === 'zh-CN' ? `峰值 ${value} · 第${step}步`
      : `max ${value}${ascii ? ' - ' : ' · '}step ${step}`
    rows.push({ kind, label: tr(language, label), peak, samples, max, step })
  }
  if (rows.length && last > first) return { rows, first, last }
}

/** Two small multiples with the same step axis. Preserve each bucket's peak
 * and link to the original step, even after the bridge downsamples a long run.
 * One real observation occupies one cell on short runs, never a stretched bar. */
export function activityRows(snap: Pick<Snapshot, 'series'>, columns: number, ascii = false, language?: Language): ActivityRow[] {
  const width = Math.min(512, safeCols(columns, 0))
  if (width < 26) return []
  const data = activitySeries(snap, width, ascii, language)
  if (!data) return []
  const { rows, first, last } = data
  const left = Math.max(...rows.map(row => cellWidth(row.label)))
  const right = Math.max(...rows.map(row => cellWidth(row.peak)))
  const room = width - left - right - 2
  if (room < 5) return []
  const bins = Math.min(room, last - first + 1)
  const levels = ascii ? '_.,:;oO#' : '▁▂▃▄▅▆▇█'
  // Separate individual samples where possible. Missing samples stay blank.
  const gap = ' '.repeat(Math.min(2, Math.floor((room - bins) / (bins - 1))))
  return rows.map(({ kind, label, peak, samples, max, step }) => {
    const values = new Array<number>(bins).fill(-1)
    for (const { id, value } of samples) {
      const index = Math.round((id - first) / (last - first) * (bins - 1))
      values[index] = Math.max(values[index]!, value)
    }
    const chart = values.map(v => v < 0 ? ' ' : levels[Math.round(v / max * 7)]).join(gap)
    return { kind, step, label: label + ' '.repeat(left - cellWidth(label)), chart: chart.padEnd(room),
      peak: ' '.repeat(right - cellWidth(peak)) + peak }
  })
}

// Choose where to start without renumbering a finding or dropping its evidence.
// Empty lists and all-recovered lists keep the usual first-slot fallback.
export function priorityIndex(issues: readonly { category?: string }[]): number {
  return Math.max(0, issues.findIndex(issue => issue.category !== 'recovered_error'))
}

/** Only the detector can establish recovery. A later success may be unrelated. */
export function findingSignal(
  issue: { kind: string; category?: string; title?: string; suggestion?: string; why?: string },
  ascii = false,
  language?: Language,
): { mark: string; tone: 'success' | 'warning' | 'error'; tip: string } {
  if (issue.category === 'recovered_error') {
    return {
      mark: (ascii ? '+ ' : '✓ ') + tr(language, 'Recovery seen'),
      tone: 'success',
      tip: tr(language, 'Verify the result before retrying.'),
    }
  }
  const tip = issue.suggestion?.trim() || issue.why?.trim() || ''
  const error = /error|failure/.test(issue.kind) || issue.category === 'system_error'
    || (!issue.category && /^System error:/i.test(issue.title ?? ''))
  return error
    ? { mark: ascii ? 'x' : '×', tone: 'error', tip }
    : { mark: '!', tone: 'warning', tip }
}

// Rune lacks Intl.Segmenter. Use code points for its plain-text captions.
let graphemeSegmenter: Intl.Segmenter | undefined
function graphemes(text: string) {
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') return Array.from(text, segment => ({ segment }))
  graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  return graphemeSegmenter.segment(text)
}
const ZERO_WIDTH = /[\p{Mark}\p{Control}\p{Format}\u200B-\u200F\uFE00-\uFE0F]/gu
const WIDE_EMOJI = /\p{Emoji_Presentation}|\p{Regional_Indicator}{2}|\u20E3/u
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u
const WIDE_BASE = /[\u1100-\u115F\u2329\u232A\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6]/u

function safeCols(value: number, min: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.floor(value)) : min
}

function graphemeWidth(segment: string): number {
  if (WIDE_EMOJI.test(segment)) {
    return segment.includes('\uFE0E') && !segment.includes('\u200D') ? 1 : 2
  }
  if (PICTOGRAPHIC.test(segment) && (segment.includes('\uFE0F') || segment.includes('\u200D'))) {
    return 2
  }
  const visible = segment.replace(ZERO_WIDTH, '')
  if (!visible) return 0
  const cp = visible.codePointAt(0)
  if (cp === undefined) return 0
  if (WIDE_BASE.test(visible) || (cp >= 0x20000 && cp <= 0x3fffd)) return 2
  return 1
}

/** Terminal cell width measured by grapheme cluster (handles CJK, ZWJ emoji, flags, and marks). */
export function cellWidth(text: string): number {
  let total = 0
  for (const { segment } of graphemes(text)) {
    total += graphemeWidth(segment)
  }
  return total
}

/** Proportional horizontal bar (Ratatui LineGauge style: thick filled + thin unfilled track). */
export function lineGaugeParts(ratio: number | null | undefined, width: number, ascii = false): GaugeParts {
  const cols = safeCols(width, 1)
  const fillChar = ascii ? '#' : '━'
  const trackChar = ascii ? '-' : '─'
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio) || ratio <= 0) {
    return { filled: '', unfilled: trackChar.repeat(cols) }
  }
  const clamped = Math.max(0, Math.min(1, ratio))
  const count = Math.min(cols, Math.max(1, Math.round(clamped * cols)))
  return { filled: fillChar.repeat(count), unfilled: trackChar.repeat(cols - count) }
}

/** Clip text cleanly to `max` terminal cells without splitting grapheme clusters. */
export function clipCells(text: string, max: number, ascii = false): string {
  if (max === Number.POSITIVE_INFINITY) return text
  const budget = safeCols(max, 0)
  if (budget === 0) return ''
  if (cellWidth(text) <= budget) return text
  const suffix = ascii ? '~' : '…'
  const suffixWidth = cellWidth(suffix)
  if (budget <= suffixWidth) return suffix.slice(0, budget)
  let out = ''
  let used = 0
  for (const { segment } of graphemes(text)) {
    const w = graphemeWidth(segment)
    if (used + w + suffixWidth > budget) break
    out += segment
    used += w
  }
  return out + suffix
}

export type Shortcut = readonly [key: string, label: string] | false | null | undefined

/** A single aligned shortcut column. Continuations keep their indent unless
 * the terminal is too narrow for both the key and a readable label. */
export function shortcutRows(items: readonly Shortcut[], width: number, ascii = false, language?: Language) {
  const cols = safeCols(width, 0)
  const entries = items.filter((item): item is readonly [string, string] => !!item)
  const rows: { key: string; label: string }[] = []
  if (!cols || !entries.length) return rows
  const keys = Math.max(...entries.map(([key]) => cellWidth(key))) + 2
  const indent = keys + 8 <= cols ? keys : 0
  const room = cols - indent
  for (const [key, label] of entries) {
    if (!indent) rows.push({ key: clipCells(key, cols, ascii), label: '' })
    let prefix = indent ? key + ' '.repeat(indent - cellWidth(key)) : ''
    let line = ''
    const flush = () => {
      rows.push({ key: prefix, label: line })
      prefix = ' '.repeat(indent)
      line = ''
    }
    for (const word of tr(language, label).trim().split(/\s+/)) {
      if (line && cellWidth(line + ' ' + word) > room) flush()
      if (line) line += ' '
      if (cellWidth(word) <= room) {
        line += word
        continue
      }
      let used = 0
      for (const { segment } of graphemes(word)) {
        const size = graphemeWidth(segment)
        if (line && used + size > room) { flush(); used = 0 }
        line += size <= room ? segment : ascii ? '~' : '…'
        used += size
      }
    }
    if (line || prefix.trim()) flush()
  }
  return rows
}

/** Titled horizontal rule (`── Title ──────────── right ──`) bounded strictly to `width` cells. */
export function sectionRule(title: string, width: number, right = '', ascii = false): string {
  const { head, label, gap, badge, tail } = sectionRuleParts(title, width, right, ascii)
  return head + label + gap + badge + tail
}

/** Keep all spacing on the strokes so native renderers can tint just the labels. */
export function sectionRuleParts(title: string, width: number, right = '', ascii = false) {
  const cols = safeCols(width, 1)
  const rule = ascii ? '-' : '─'
  const cleanTitle = title.replace(/\s+/g, ' ').trim()
  const cleanRight = right.replace(/\s+/g, ' ').trim()
  if (cols < 12) return { head: '', label: clipCells(cleanTitle, cols, ascii), gap: '', badge: '', tail: '' }
  const head = rule.repeat(2) + ' '
  // Drop a badge that would leave fewer than four cells for the heading.
  const badge = cols >= cellWidth(cleanRight) + 14 ? cleanRight : ''
  const tail = badge ? ' ' + rule.repeat(2) : ''
  const room = cols - head.length - cellWidth(badge) - tail.length
  const label = clipCells(cleanTitle, room - (badge ? 4 : 2), ascii)
  const space = badge ? ' ' : ''
  const gap = ' ' + rule.repeat(room - cellWidth(label) - 1 - space.length) + space
  return { head, label, gap, badge, tail }
}

/** Crisp horizontal hairline rule bounded to `width` cells. */
export function horizontalRule(width: number, ascii = false): string {
  return (ascii ? '-' : '─').repeat(safeCols(width, 1))
}

/** Ratatui-style vertical scrollbar glyphs (`┃` thumb over `┆` track) for a viewport slice. */
export function scrollbarColumn(total: number, visible: number, offset: number, height: number, ascii = false): string[] {
  if (!Number.isFinite(total) || !Number.isFinite(visible) || !Number.isFinite(height)) return []
  const rows = Math.max(0, Math.floor(height))
  if (rows === 0 || total <= visible || visible <= 0) return []
  const thumb = ascii ? '#' : '┃'
  const track = ascii ? '|' : '┆'
  const maxOffset = Math.max(1, total - visible)
  const thumbSize = Math.max(1, Math.min(rows, Math.round((visible / total) * rows)))
  const travel = Math.max(0, rows - thumbSize)
  const safeOffset = Number.isFinite(offset) ? offset : 0
  const start = travel === 0 ? 0 : Math.min(travel, Math.round((Math.max(0, Math.min(maxOffset, safeOffset)) / maxOffset) * travel))
  return Array.from({ length: rows }, (_, i) => (i >= start && i < start + thumbSize ? thumb : track))
}
