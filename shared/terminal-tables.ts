export type Measure = (text: string) => number
// Desktop has no Bun globals. Reserve two cells for wide glyphs in its
// monospace result font; terminals supply their renderer’s stringWidth.
export const displayWidth: Measure = value => value.replace(/\p{Mark}/gu, '').replace(/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFF01-\uFF60]|\p{Extended_Pictographic}/gu, 'xx').length

const PLACEHOLDER_CELL = /^(?:|[—\-–]|N\/A)$/i
const NUMERIC_CELL = /^(?:[✓×!]\s*)?[+-]?(?:[$€£¥]\s*)?\d[\d.,]*(?:(?:h\d+m|m\d+s)|(?:\s*(?:%|k|M|B|G|T|ms|s|m|h|KB|MB|GB|TB|×|x|tok|tokens?|steps?|tools?|calls?)))?$/i

function tableText(headers: string[], rows: string[][], columns: number, measure: Measure): string {
  if (!rows.length) return 'No rows.'
  const widths = headers.map(header => measure(header))
  for (const row of rows) row.forEach((cell, index) => { widths[index] = Math.max(widths[index]!, measure(cell)) })
  if (widths.reduce((total, width) => total + width, 2 * (headers.length - 1)) <= Math.min(columns, 240)) {
    const rightAligned = headers.map((_, index) => {
      if (index === 0) return false
      let numeric = false
      for (const row of rows) {
        const value = row[index]!.trim()
        if (PLACEHOLDER_CELL.test(value)) continue
        if (!NUMERIC_CELL.test(value)) return false
        numeric = true
      }
      return numeric
    })
    const format = (row: string[]) => row.map((cell, index) => {
      const pad = ' '.repeat(widths[index]! - measure(cell))
      return rightAligned[index] ? pad + cell : cell + pad
    }).join('  ')
    return [format(headers), widths.map(width => '─'.repeat(width)).join('  '), ...rows.map(format)].join('\n')
  }
  return rows.map((row, index) => [`${index + 1}.`, ...headers.map((name, column) => `${name}: ${row[column]}`)].join('\n')).join('\n\n')
}

type Block =
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'code'; text: string; code: string }
  | { kind: 'text'; text: string }

/** Parse the bridge's pipe tables once, preserving literal code and malformed rows. */
export function tableBlocks(text: string): Block[] {
  const split = (line: string): string[] => {
    const body = line.trim().replace(/^\|/, '').replace(/\|$/, '')
    const cells: string[] = []
    let cell = ''
    for (let i = 0; i < body.length; i++) {
      const char = body[i]!
      if (char === '\\' && body[i + 1] === '|') { cell += '|'; i++ }
      else if (char === '|') { cells.push(cell.trim()); cell = '' }
      else cell += char
    }
    cells.push(cell.trim())
    return cells
  }
  const lines = text.split('\n')
  const output: Block[] = []
  let start = 0
  const flush = (end: number) => {
    if (end > start) output.push({ kind: 'text', text: lines.slice(start, end).join('\n') })
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker) {
      flush(i)
      let end = i + 1
      while (end < lines.length) {
        const close = /^\s*(`{3,}|~{3,})/.exec(lines[end]!)?.[1]
        if (close && close[0] === marker[0] && close.length >= marker.length && /^\s*[`~]+\s*$/.test(lines[end]!)) break
        end++
      }
      output.push({ kind: 'code', text: lines.slice(i, end + 1).join('\n'), code: lines.slice(i + 1, end).join('\n') })
      i = end
      start = end + 1
      continue
    }
    if (!line.trimStart().startsWith('|') || !lines[i + 1]?.trimStart().startsWith('|') || !split(lines[i + 1]!).every(cell => /^:?-{3,}:?$/.test(cell))) continue
    let end = i + 2
    while (end < lines.length && lines[end]!.trimStart().startsWith('|')) end++
    const headers = split(line).map((name, column) => name.replaceAll('_', ' ').trim() || (column === 0 ? 'Metric' : column === 1 ? 'Value' : `Value ${column}`))
    const rows = lines.slice(i + 2, end).map(split)
    if (rows.every(row => row.length === headers.length)) {
      flush(i)
      output.push({ kind: 'table', headers, rows })
      start = end
    }
    i = end - 1
  }
  flush(lines.length)
  return output
}

/** Keep short comparison tables side by side, and use cards if any row would wrap. */
export function formatTables(text: string, columns = 76, measure: Measure = displayWidth): string {
  return tableBlocks(text).map(block => block.kind === 'table'
    ? tableText(block.headers, block.rows, columns, measure)
    : block.text).join('\n')
}
