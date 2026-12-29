import { describe, expect, test } from 'bun:test'
import { cellWidth, clipCells, horizontalRule, lineGaugeParts, scrollbarColumn, sectionRule } from '../../shared/tui-widgets.js'

describe('shared/tui-widgets', () => {
  test('lineGaugeParts handles empty, fractional, full, out-of-range, and ASCII ratios', () => {
    expect(lineGaugeParts(null, 10)).toEqual({ filled: '', unfilled: '──────────' })
    expect(lineGaugeParts(undefined, 8, true)).toEqual({ filled: '', unfilled: '--------' })
    expect(lineGaugeParts(0, 6)).toEqual({ filled: '', unfilled: '──────' })
    expect(lineGaugeParts(-0.5, 6)).toEqual({ filled: '', unfilled: '──────' })
    expect(lineGaugeParts(Number.NaN, 6)).toEqual({ filled: '', unfilled: '──────' })
    expect(lineGaugeParts(0.01, 10)).toEqual({ filled: '━', unfilled: '─────────' })
    expect(lineGaugeParts(0.5, 10)).toEqual({ filled: '━━━━━', unfilled: '─────' })
    expect(lineGaugeParts(1.5, 8)).toEqual({ filled: '━━━━━━━━', unfilled: '' })
    expect(lineGaugeParts(0.75, 8, true)).toEqual({ filled: '######', unfilled: '--' })
  })

  test('clipCells preserves grapheme clusters, ZWJ emoji, flags, and wide CJK display-width budgets', () => {
    expect(cellWidth('👨‍👩‍👧‍👦')).toBe(2)
    expect(cellWidth('🇺🇸')).toBe(2)
    expect(cellWidth('测试')).toBe(4)
    expect(clipCells('hello', 10)).toBe('hello')
    expect(clipCells('hello world', 6)).toBe('hello…')
    expect(clipCells('hello world', 6, true)).toBe('hello~')
    expect(clipCells('测试会话标题', 7)).toBe('测试会…')
    expect(cellWidth(clipCells('测试会话标题', 7))).toBeLessThanOrEqual(7)
    expect(clipCells('👨‍👩‍👧‍👦hello', 3)).toBe('👨‍👩‍👧‍👦…')
    expect(clipCells('👨‍👩‍👧‍👦hello', 4)).toBe('👨‍👩‍👧‍👦h…')
    expect(clipCells('👨‍👩‍👧‍👦hello', 2)).toBe('…')
    expect(clipCells('🇺🇸hello', 3)).toBe('🇺🇸…')
    expect(clipCells('🇺🇸hello', 2)).toBe('…')
    expect(clipCells('abc', 0)).toBe('')
  })

  test('sectionRule fits exact cell budgets across wide, narrow, CJK, right badge, and ASCII inputs', () => {
    for (const width of [8, 12, 24, 48, 80]) {
      const unicode = sectionRule('Top issues', width, '3 issues')
      expect(cellWidth(unicode)).toBeLessThanOrEqual(width)
      if (width >= 24) expect(cellWidth(unicode)).toBe(width)
      const solo = sectionRule('Trends · earlier → later', width)
      expect(cellWidth(solo)).toBeLessThanOrEqual(width)
      const exactTitle = sectionRule('Hello World!', width)
      expect(cellWidth(exactTitle)).toBeLessThanOrEqual(width)
      const cjk = sectionRule('会话健康状态详情测试', width)
      expect(cellWidth(cjk)).toBeLessThanOrEqual(width)
      const cjkBadge = sectionRule('会话健康状态', width, '2项')
      expect(cellWidth(cjkBadge)).toBeLessThanOrEqual(width)
      const ascii = sectionRule('Health', width, 'ok', true)
      expect(ascii).not.toMatch(/[─━]/)
      expect(cellWidth(ascii)).toBeLessThanOrEqual(width)
    }
    expect(sectionRule('Health', 30)).toBe('── Health ' + '─'.repeat(20))
    expect(sectionRule('Top issues', 36, '2 issues')).toMatch(/^── Top issues ─+ 2 issues ──$/)
    expect(cellWidth(sectionRule('Top issues', 36, '2 issues'))).toBe(36)
  })

  test('horizontalRule produces exact width in Unicode and ASCII', () => {
    expect(horizontalRule(5)).toBe('─────')
    expect(horizontalRule(5, true)).toBe('-----')
    expect(horizontalRule(0)).toBe('─')
  })

  test('scrollbarColumn returns empty when content fits and tracks thumb from top to bottom when overflowing', () => {
    expect(scrollbarColumn(10, 10, 0, 10)).toEqual([])
    expect(scrollbarColumn(5, 10, 0, 10)).toEqual([])
    const top = scrollbarColumn(40, 10, 0, 8)
    expect(top).toHaveLength(8)
    expect(top[0]).toBe('┃')
    expect(top.at(-1)).toBe('┆')
    const bottom = scrollbarColumn(40, 10, 30, 8)
    expect(bottom[0]).toBe('┆')
    expect(bottom.at(-1)).toBe('┃')
    const ascii = scrollbarColumn(40, 10, 15, 6, true)
    expect(ascii.every(ch => ch === '#' || ch === '|')).toBe(true)
    expect(ascii.includes('#')).toBe(true)
  })
})
