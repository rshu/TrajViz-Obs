import { parseArgs, quoteArgument, tokenize } from '../hooks/lib/args.js'
import { tr, type Language } from './language.js'

const VIEW_TITLES: Record<string, string> = {
  workflow: 'Full timeline',
  tool_usage: 'Full tool ranking',
  tool_outcomes: 'Full tool ranking',
  agent_swimlane: 'Agent swimlane',
  hotspots: 'Hotspots',
  data_quality: 'Data quality',
  issues: 'All issues',
}

/** Human-readable localized title for a bridge command result, without raw flags or file paths. */
export function resultTitle(args: string, language?: Language): string {
  const { sub, positional, flags } = parseArgs(args)
  if (!sub || sub === 'overview') return tr(language, 'Overview')
  if (sub === 'step' && positional[0] && /^\d+$/.test(positional[0])) return tr(language, 'Step ' + positional[0])
  if (sub === 'view' && positional[0]) return tr(language, VIEW_TITLES[positional[0]] ?? positional[0].replaceAll('_', ' '))
  if (sub === 'timeline') return tr(language, 'Full timeline')
  if (sub === 'issues') return tr(language, 'Issues')
  if (sub === 'patterns') return tr(language, 'Patterns')
  if (sub === 'agents') return tr(language, 'Agents')
  if (sub === 'context') return tr(language, 'Context')
  if (sub === 'sessions') return tr(language, 'Sessions')
  if (sub === 'analyze') return tr(language, 'AI analysis')
  if (sub === 'auto_fix') {
    const issue = typeof flags.issue === 'string' && /^\d+$/.test(flags.issue) ? flags.issue
      : positional[0]?.startsWith('#') && /^\d+$/.test(positional[0].slice(1)) ? positional[0].slice(1) : ''
    return tr(language, 'Fix preview') + (issue ? ' #' + issue : '')
  }
  if (sub === 'dashboard') return tr(language, 'Dashboard')
  if (sub === 'doctor') return tr(language, 'Doctor')
  if (sub === 'help') return tr(language, 'Help')
  return tr(language, [sub, ...positional].filter(Boolean).join(' ') || 'Result')
}

export const PAGED_COMMANDS = ['view', 'issues', 'health', 'patterns', 'agents', 'context', 'timeline']
type ResultPage = { label: string; previous?: string; next?: string }
export type Page = { unit: string; offset: number; count: number; total: number }
export type PageRequest = { args: string; back?: PageRequest }

/** Keep visited offsets only for the lifetime of this result. With clipped
 * pages, subtracting the requested limit can jump over a page on the way back. */
export function resultNavigation(args: string, data: unknown, back?: PageRequest) {
  const page = resultPage(args, data)
  return page && {
    label: page.label,
    previous: page.previous ? back ?? { args: page.previous } : undefined,
    next: page.next ? { args: page.next, back: { args, back } } : undefined,
  }
}

/** Keep the command and its session selector intact. A clipped page may contain
 * fewer rows than requested, and grouped sparklines page by line, not point. */
export function resultPage(args: string, data: unknown): ResultPage | undefined {
  if (!data || typeof data !== 'object' || !('rows_total' in data)) return
  const { sub, flags } = parseArgs(args)
  if (!PAGED_COMMANDS.includes(sub)) return
  const limit = Number(flags.limit ?? 25), offset = Number(flags.offset ?? 0)
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) return
  const { page, inline } = data as { page?: Page; inline?: { data?: unknown } }
  if (!page && inline?.data !== undefined) return // the bridge supplied the entire JSON document
  if (page && (page.offset !== offset || !['lines', 'rows'].includes(page.unit))) return
  const total = page ? page.total : data.rows_total
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return
  const unit = sub === 'patterns' && flags.json === undefined ? 'Findings' : page?.unit === 'lines' ? 'Lines' : 'Rows'
  if (!total) return { label: 'No ' + unit.toLowerCase() }
  const remaining = Math.max(0, total - offset)
  const count = page ? page.count : Math.min(limit, remaining)
  if (!Number.isInteger(count) || count < 0 || count > Math.min(limit, remaining)) return
  const tokens = tokenize(args).filter((token, i, all) =>
    !/^-{1,2}offset(?:=|$)/.test(token) && !/^-{1,2}offset$/.test(all[i - 1] ?? ''))
  const command = tokens.map(token => !token || /[\s"'\\]/.test(token) ? quoteArgument(token) : token).join(' ')
  const at = (value: number) => `${command} --offset ${value}`
  return {
    label: count ? `${unit} ${offset + 1}–${offset + count} of ${total}` : `No ${unit.toLowerCase()} at this offset · ${total} total`,
    ...(offset ? { previous: at(Math.max(0, Math.min(offset, total) - limit)) } : {}),
    ...(count && count < remaining ? { next: at(offset + count) } : {}),
  }
}
