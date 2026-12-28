import { parseArgs } from './shared/args.js'
import { commandDisplay, type DisplayResult, type Page } from './tui-model.js'

/** Keep only the current and adjacent bridge windows for one command. The
 * bridge limits each to 500 entries / 200 KiB. No transcript or disk cache. */
export class ViewPages {
  private windows: Array<(offset: number, limit: number) => DisplayResult | undefined> = []
  constructor(private readonly surface: 'terminal' | 'desktop' = 'terminal') {}

  add(result: DisplayResult): boolean {
    const data = result.data
    if (!data || typeof data !== 'object' || !('rows_total' in data)) return false
    const { page, inline, view } = data as { page?: Page; inline?: { table?: string; series?: string }; view?: { id: string } }
    const source = inline?.table ?? inline?.series
    if (!page || !['rows', 'lines'].includes(page.unit) || typeof source !== 'string' ||
        ![page.offset, page.count, page.total].every(Number.isSafeInteger) || page.offset < 0 ||
        page.count < 1 || page.count > 500 || page.offset + page.count > page.total) return false

    // Tables have two header lines. Bar charts and grouped sparklines have
    // one line per entry. Keep the points/step span, replace only the range.
    // Findings keep the cited step, evidence and action in one paragraph.
    const patterns = view?.id === 'hotspots' && inline?.series !== undefined
    const separator = patterns ? '\n\n' : '\n'
    const lines = source.split(separator), header = inline?.table !== undefined ? 2 : 0
    const end = header + page.count, at = result.text.lastIndexOf(source)
    if (at < 0 || lines.length < end) return false
    const points = page.unit === 'lines' ? lines[end]?.replace(/ · lines .*$/, '') : undefined
    const prefix = result.text.slice(0, at), suffix = result.text.slice(at + source.length)
    this.windows.unshift((offset, limit) => {
      const first = offset - page.offset
      if (first < 0 || first >= page.count) return
      const count = Math.min(page.count - first, limit)
      const body = [...lines.slice(0, header), ...lines.slice(header + first, header + first + count)].join(separator)
      const range = `${patterns ? 'Findings' : page.unit} ${offset + 1}–${offset + count} of ${page.total}`
      const text = patterns && count === page.total ? body : body + (points ? '\n' + points + ' · ' : '\n\n') + range
      return commandDisplay({
        text: prefix + text + suffix,
        data: { ...data, page: { ...page, offset, count }, inline: header ? { table: text } : { series: text } },
      }, this.surface)
    })
    this.windows.length = Math.min(this.windows.length, 2)
    return true
  }

  read(args: string): DisplayResult | undefined {
    const { flags } = parseArgs(args)
    const offset = Number(flags.offset ?? 0), limit = Number(flags.limit ?? 25)
    for (const window of this.windows) {
      const result = window(offset, limit)
      if (result) return result
    }
  }
}
