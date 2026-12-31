import { tr, uiText, type Language } from './language.js'
import { displayWidth } from './terminal-tables.js'
import type { Snapshot, TimelineRow } from '../types/index.js'
import { displayText, fmtCompact, fmtInt, fmtSecs } from '../hooks/lib/display.js'

export type TimelineEntry = {
  step: number
  user: boolean
  header: string
  preview: string
  divider?: string
  earlier: boolean
  failed: boolean
  unknown: boolean
}

/** Keep original step IDs even when filtering. A missing outcome does not establish a failure. */
function entry(row: TimelineRow, snap: Snapshot, columns: number, language?: Language): TimelineEntry {
  const failed = (row.errors ?? 0) > 0 || row.category.includes('error')
  const unknown = row.unknown_outcomes ? `${fmtInt(row.unknown_outcomes)} unknown` : row.errors === null && row.tool_calls ? 'unknown' : ''
  // An agent-level error is already named by its category, not a failed tool call.
  const outcomes = [row.errors ? `${fmtInt(row.errors)} failed` : '', unknown].filter(Boolean).join(', ')
  const calls = row.tool_calls ? `${fmtInt(row.tool_calls)} tool${row.tool_calls === 1 ? '' : 's'}` : ''
  const tools = uiText(language, calls && outcomes ? `${calls} (${outcomes})` : calls || outcomes)
  const agent = row.agent && !['main', '__main__', '__user__', '—'].includes(row.agent)
    ? snap.agents.find(a => a.id === row.agent)?.label ?? row.agent : ''
  const category = row.category !== row.role ? tr(language, row.category.replace(/_/g, ' ')) : ''
  const role = `${failed ? '× ' : unknown ? '— ' : ''}#${row.step} ${tr(language, row.role)}`
  const duration = row.duration_s ? row.duration_s < 0.05 ? '<0.1s' : fmtSecs(row.duration_s) : ''
  const tokUnit = language === 'zh-CN' ? '令牌' : 'tok'
  const tokens = row.tokens ? `${fmtCompact(row.tokens)} ${tokUnit}` : row.tokens === null && row.role === 'assistant' ? (language === 'zh-CN' ? '— 令牌' : '— tokens') : ''
  const full = [role, category, agent, tools, duration, tokens].filter(Boolean).join(' · ')
  const compact = [role, tools || category, duration, tokens, agent].filter(Boolean).join(' · ')
  return {
    step: row.step, user: row.role === 'user', failed, unknown: !!unknown, earlier: false,
    header: displayText(columns > 0 && displayWidth(full) > columns ? compact : full).replace(/\s+/g, ' '),
    preview: displayText(row.preview).replace(/\s+/g, ' ').trim(),
  }
}

/** Turn boundaries follow the original session, even when a filter hides the prompt itself. */
export function timelineEntries(snap: Snapshot, errorsOnly = false, columns = 0, pageSize?: number, language?: Language): TimelineEntry[] {
  const recent = snap.timeline
  const older = snap.timeline_history?.steps ?? []
  const entries: TimelineEntry[] = []
  let previous: number | undefined
  // Older cache documents have no turn field. Reconstruct only when the first prompt is visible.
  let inferred = recent[0]?.step === 0 ? 0 : undefined
  const turns = recent.map(row => {
    if (inferred !== undefined && row.role === 'user' && ['main', '__main__', '__user__', ''].includes(row.agent)) inferred++
    return row.turn === undefined ? inferred : row.turn
  })
  for (const rows of [recent, older]) {
    let earlier = rows === older
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!
      const item = entry(row, snap, columns, language)
      if (errorsOnly && !item.failed) continue
      const turn = rows === recent ? turns[i] : row.turn
      const pageStart = pageSize && entries.length % pageSize === 0
      if (turn && (turn !== previous || earlier || pageStart)) item.divider = `── ${tr(language, 'Turn')} ${turn} ──`
      previous = turn ?? undefined
      item.earlier = earlier
      earlier = false
      entries.push(item)
    }
  }
  return entries
}

export function timelineNote(snap: Snapshot, errorsOnly: boolean, language?: Language): string | undefined {
  const omitted = snap.timeline_history?.omitted_errors
  if (language === 'zh-CN') {
    if (omitted) return `更早还有 ${fmtInt(omitted)} 个出错步骤。请打开完整工作流查看。`
    if (errorsOnly && !snap.timeline_history && snap.timeline[0]?.step) return '仅显示最近步骤中的错误。刷新可查看更早的记录。'
    return
  }
  if (omitted) return `${fmtInt(omitted)} more earlier error steps. Open the full workflow to inspect them.`
  if (errorsOnly && !snap.timeline_history && snap.timeline[0]?.step) return 'Errors in recent steps only. Refresh for earlier evidence.'
  return undefined
}
