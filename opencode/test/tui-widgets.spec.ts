import { describe, expect, test } from 'bun:test'
import { cellWidth, clipCells, findingSignal, horizontalRule, lineGaugeParts, priorityIndex, scrollbarColumn, sectionRule, shortcutRows } from '../../shared/tui-widgets.js'

describe('shared/tui-widgets', () => {
  test('unresolved findings take priority without sorting the issue list or changing export IDs', () => {
    const recovered = {category:'recovered_error', issue_id:1}
    const pending = {category:'antipattern', issue_id:7}
    const rows = [recovered, pending]
    expect(rows[priorityIndex(rows)]).toBe(pending)
    expect(rows[0]).toBe(recovered)
    expect(priorityIndex([recovered, recovered])).toBe(0)
    expect(priorityIndex([])).toBe(0)
    expect(priorityIndex([{}, recovered])).toBe(0)
  })

  test('shortcut guide omits unavailable actions and keeps wrapped descriptions aligned', () => {
    expect(shortcutRows([false, undefined, null], 40)).toEqual([])
    expect(shortcutRows([['r', 'Refresh']], NaN)).toEqual([])
    expect(shortcutRows([['Esc', 'Return to prompt'], false, ['r', 'Refresh']], 14)).toEqual([
      { key: 'Esc  ', label: 'Return to' },
      { key: '     ', label: 'prompt' },
      { key: 'r    ', label: 'Refresh' },
    ])
    expect(shortcutRows([['Tab', 'Next tab']], 8)).toEqual([{ key: 'Tab', label: '' }, { key: '', label: 'Next tab' }])
  })

  test('shortcut rows fit even at one cell and wrap long words at grapheme boundaries', () => {
    for (let width = 1; width <= 72; width++) {
      const label = '👩‍💻查看文件'.repeat(8)
      const rows = shortcutRows([['← / →', label], ['Esc', 'Back']], width)
      for (const row of rows) expect(cellWidth(row.key + row.label)).toBeLessThanOrEqual(width)
      if (width >= 2) expect(rows.map(row => row.label).join('')).toBe(label + 'Back')
    }
    expect(shortcutRows([['x', '文']], 1, true).at(-1)?.label).toBe('~')
  })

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
    expect(cellWidth('©')).toBe(1)
    expect(cellWidth('⚠')).toBe(1)
    expect(cellWidth('⚠️')).toBe(2)
    expect(cellWidth('↔')).toBe(1)
    expect(cellWidth('\uFEFFa\u2066b\u2069')).toBe(2)
    expect(clipCells('hello', 10)).toBe('hello')
    expect(clipCells('hello', Number.POSITIVE_INFINITY)).toBe('hello')
    expect(clipCells('hello world', Number.NaN)).toBe('')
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
    expect(horizontalRule(Number.NaN)).toBe('─')
    expect(horizontalRule(Number.POSITIVE_INFINITY)).toBe('─')
    expect(lineGaugeParts(0.5, Number.NaN)).toEqual({ filled: '━', unfilled: '' })
    expect(scrollbarColumn(40, 10, Number.NaN, 5)).toEqual(['┃', '┆', '┆', '┆', '┆'])
    expect(scrollbarColumn(40, 10, 0, Number.POSITIVE_INFINITY)).toEqual([])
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

test('recovery markers require detector evidence and do not erase the recorded failure', () => {
  const issue = { kind: 'error', title: 'Recovered', suggestion: '  Read the evidence.  ', why: 'Original explanation' }
  expect(findingSignal(issue)).toEqual({ mark: '×', tone: 'error', tip: 'Read the evidence.' })
  expect(findingSignal({ ...issue, category: 'recovered_error' }).mark).toBe('✓ Recovery seen')
  expect(findingSignal({ ...issue, category: 'recovered_error' }, true).mark).toBe('+ Recovery seen')
  expect(findingSignal({ kind: 'repeated_failure' }, true).mark).toBe('x')
  expect(findingSignal({ kind: 'warning', title: 'System error: legacy' }).tone).toBe('error')
  expect(findingSignal({ kind: 'edit_loop', why: 'Read the output.' })).toEqual({
    mark: '!', tone: 'warning', tip: 'Read the output.',
  })
})
