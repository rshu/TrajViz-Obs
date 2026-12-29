// Ratatui-inspired terminal primitives shared across Claude Code, OpenCode, Pi, and DevEco.
// Pure string helpers with grapheme-safe width bounds and TERM=dumb / NO_COLOR fallbacks.

export type GaugeParts = { filled: string; unfilled: string }

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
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
  for (const { segment } of graphemeSegmenter.segment(text)) {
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
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const w = graphemeWidth(segment)
    if (used + w + suffixWidth > budget) break
    out += segment
    used += w
  }
  return out + suffix
}

/** Titled horizontal rule (`── Title ──────────── right ──`) bounded strictly to `width` cells. */
export function sectionRule(title: string, width: number, right = '', ascii = false): string {
  const cols = safeCols(width, 1)
  const rule = ascii ? '-' : '─'
  const cleanTitle = title.replace(/\s+/g, ' ').trim()
  const cleanRight = right.replace(/\s+/g, ' ').trim()
  if (cols < 12) return clipCells(cleanTitle, cols, ascii)
  const lead = rule.repeat(2) + ' '
  const trail = ' ' + rule.repeat(2)
  const rightPart = cleanRight ? ' ' + cleanRight + trail : ''
  const rightWidth = cellWidth(rightPart)
  const minMid = cleanRight ? 2 : 1
  const titleBudget = cols - cellWidth(lead) - rightWidth - minMid - 1
  if (titleBudget < 4) {
    // Drop right badge when narrow so the section title stays legible.
    const soloBudget = cols - cellWidth(lead) - 2
    const head = clipCells(cleanTitle, soloBudget, ascii)
    const fill = Math.max(1, cols - cellWidth(lead) - cellWidth(head) - 1)
    return `${lead}${head} ${rule.repeat(fill)}`
  }
  const head = clipCells(cleanTitle, titleBudget, ascii)
  if (cleanRight) {
    const mid = Math.max(1, cols - cellWidth(lead) - cellWidth(head) - 1 - rightWidth)
    return `${lead}${head} ${rule.repeat(mid)}${rightPart}`
  }
  const tail = Math.max(1, cols - cellWidth(lead) - cellWidth(head) - 1)
  return `${lead}${head} ${rule.repeat(tail)}`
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
