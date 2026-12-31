import { tr, type Language } from './language.js'
/** Short, wrapping descriptions for the pane. The full views retain all detector fields. */
import type { Patterns, Snapshot } from '../types'
import { costText } from './statusline'
import { clip, displayText, fmtCompact, fmtInt, fmtPct, fmtSecs, quantity, stepsText } from '../hooks/lib/display'

type Row = Record<string, unknown>
type Section = { key: keyof Patterns; title: string; lines: string[] }

const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : null
const text = (v: unknown) => typeof v === 'string' ? displayText(v).replace(/\s+/g, ' ').trim() : ''
const items = (v: unknown): unknown[] => Array.isArray(v) ? v : []
const tools = (v: unknown) => clip(items(v).map(text).filter(Boolean).join(' → '), 80)
const steps = (v: unknown) => stepsText(items(v).map(number))
const step = (v: unknown) => `Step ${fmtInt(number(v))}`
const count = (v: unknown) => typeof v === 'number' && v > 1 ? `${fmtInt(v)}×` : ''
const line = (...parts: string[]) => parts.filter(Boolean).join(' · ')
const percent = (v: unknown) => typeof v === 'number' ? v * 100 : null

function range(row: Row): string {
  const span = items(row.span)
  const first = number(row.start_step ?? row.start ?? span[0])
  const last = number(row.end_step ?? row.end ?? span[1])
  if (first === null) return steps(row.steps)
  return last === null || first === last ? step(first) : `Steps ${fmtInt(first)}–${fmtInt(last)}`
}

function failureLabel(row: Row): string {
  return text(row.cluster_label) || [text(row.tool), text(row.pattern ?? row.message ?? row.example_error)].filter(Boolean).join(': ')
}

function failure(row: Row): string {
  const recovery = tools(row.recovery_path)
  return line(clip(failureLabel(row), 80), count(row.count), steps(row.steps), recovery && `recovery via ${recovery}`)
}

/** Use the primary command, not a detector regex or a later stage in a pipeline. */
function toolSelection(row: Row): string {
  const command = text(row.command)
  const name = command.split(' ', 1)[0]?.split('/').pop()
  let hint = ''
  switch (name) {
    case 'cat': case 'head': case 'tail':
      hint = 'try Read'
      break
    case 'sed':
      if (/^\S+ -n\b/.test(command)) hint = 'try Read'
      break
    case 'rg':
      hint = /^\S+ --files(?: |$)/.test(command) ? 'try Glob' : 'try Grep'
      break
    case 'grep': case 'egrep': case 'fgrep':
      hint = 'try Grep'
      break
    case 'find': case 'fd': case 'ls':
      if (!/ -(?:exec(?:dir)?|delete|ok(?:dir)?)\b/.test(command)) hint = 'try Glob'
      break
  }
  return line(step(row.step), clip(command, 80), hint)
}

// Summarize each ranking separately so a full latency list never crowds out the others.
const ranking = (title: string, rows: Row[] | undefined, value: (r: Row) => string) =>
  rows?.length ? line(title, ...rows.map(r => `#${fmtInt(number(r.index))} ${value(r)}`)) : ''
const costRanking = (rows?: Row[]) => ranking('Highest cost', rows, r => costText(typeof r.usd === 'number'
  ? { usd: r.usd, source: r.source === 'estimate' ? 'estimate' : undefined } : undefined, 4))

function hotspots(data: Patterns['hotspots']): string[] {
  if (Array.isArray(data)) return data.map(row => line(text(row.file), quantity(number(row.touches), 'touch', 'touches')))
  return [
    ranking('Slowest', data.slowest, r => fmtSecs(number(r.duration))),
    ranking('Most tokens', data.heaviest?.filter(r => r.role !== 'user'), r => fmtCompact(number(r.tokens_total))),
    costRanking(data.costliest),
    ranking('Lowest cache read', data.lowest_cache_read, r => fmtPct(percent(r.cache_ratio))),
    ranking('Context growth', data.top_growth, r => typeof r.growth === 'number' ? `+${fmtCompact(r.growth)}` : '—'),
  ].filter(Boolean)
}

function describe(p: Patterns): Section[] {
  const clusters = Array.isArray(p.error_clusters) ? p.error_clusters : p.error_clusters.clusters
  const chains = Array.isArray(p.failure_chains) ? p.failure_chains : p.failure_chains.chains
  // TrajViz derives failure patterns from error clusters. Prefer the version with the recovery path.
  const distinct = clusters.filter(c => !p.failure_patterns.some(f =>
    failureLabel(c) === failureLabel(f) && c.error_class === f.error_class && c.count === f.count &&
    items(c.steps).join(',') === items(f.steps).join(',')))
  return [
    { key: 'hotspots', title: 'Hotspots', lines: hotspots(p.hotspots) },
    { key: 'tool_sequences', title: 'Tool sequences', lines: p.tool_sequences.map(r =>
      line(tools(r.sequence), count(r.frequency ?? r.count), steps(r.step_indices))) },
    { key: 'failure_patterns', title: 'Failures and recovery', lines: p.failure_patterns.map(failure) },
    { key: 'error_clusters', title: 'Error clusters', lines: distinct.map(failure) },
    { key: 'failure_chains', title: 'Failure chains', lines: chains.map(r =>
      line(r.start === r.end ? 'Isolated failure' : 'Consecutive failures', steps(r.steps) || range(r), text(r.spawning_agent))) },
    { key: 'fruitless_streaks', title: 'Searches without results', lines: p.fruitless_streaks.map(r =>
      line(range(r), quantity(number(r.length), 'search', 'searches'), tools(r.tools))) },
    { key: 'tool_selection', title: 'Tool selection', lines: p.tool_selection.map(toolSelection) },
    { key: 'edit_thrash', title: 'Repeated edits', lines: p.edit_thrash.map(r =>
      line(clip(text(r.path ?? r.file), 80), quantity(number(r.count ?? r.edits), 'edit'),
        r.fail_count ? `${fmtInt(number(r.fail_count))} failed` : '', range(r))) },
    { key: 'repeated_searches', title: 'Repeated searches', lines: p.repeated_searches.map(r =>
      line(clip(text(r.display ?? r.query), 80), count(r.count), steps(r.steps))) },
    { key: 'phase_regressions', title: 'Phase regressions', lines: p.phase_regressions.map(r =>
      line(step(r.step_idx), tools([r.from_phase, r.to_phase]),
        typeof r.span_fraction === 'number' ? `${fmtPct(percent(r.span_fraction), 1)} of steps` : '',
        r.category === 'intentional_iteration' ? 'possibly planned' : r.category === 'unintentional_drift' ? 'possible rework' : '')) },
    { key: 'premature_compactions', title: 'Premature compactions', lines: p.premature_compactions.map(r => {
      const before = number(r.before_pct ?? r.pct)
      return line(step(r.step), before === null ? '' : `${fmtPct(before)} full`, r.grew ? 'no space freed' : '', text(r.agent))
    }) },
  ]
}

export type PatternAction = { label: string; command: string }
export type PatternSection = { title: string; lines: string[]; citations?: number[]; actions?: PatternAction[] }

function patternCoverage(snap: Snapshot): (string | undefined)[] {
  const availability = snap.availability ?? {}
  const statuses = Object.keys(snap.patterns).filter(k => k !== 'insights' && k !== 'insights_zh').map(k => availability[k]?.status)
  if (availability.step_durations) statuses.push(availability.step_durations.status)
  const tokens = availability.token_usage
  // Reasoning and output can be missing even when every input comparison is measured.
  if (tokens) {
    const complete = ['total', 'input', 'cache_read', 'cache_write']
      .every(field => tokens.fields?.['tokens.' + field]?.status === 'observed')
    statuses.push(complete ? 'observed' : tokens.status)
  }
  return statuses
}

/** Keep the bridge's ranking and citations together. An empty ranking is a
 * result in its own right, even when ordinary steps appear in the raw views. */
export function patternSections(snap: Snapshot, language?: Language): PatternSection[] {
  const insights = language === 'zh-CN' ? snap.patterns.insights_zh ?? snap.patterns.insights : snap.patterns.insights
  if (!Array.isArray(insights)) return legacySections(snap)
  const sections: PatternSection[] = insights.slice(0, 6).map((row, index) => ({
    title: `${index + 1}. ${text(row.title)}`,
    lines: [text(row.evidence), `→ ${text(row.action)}`],
    citations: [...new Set(row.steps.filter(n => Number.isSafeInteger(n) && n >= 0))].slice(0, 3),
  }))
  const coverage = patternCoverage(snap)
  const limited = coverage.some(s => s === 'partial' || s === 'unavailable')
  const unavailable = !sections.length && limited && coverage.every(s => s === 'unavailable')
  const lines: string[] = []
  if (!sections.length && !unavailable) lines.push(limited
    ? 'No recurring problems or unusual spikes in the recorded data.'
    : 'No recurring problems or unusual spikes found.')
  const actions: PatternAction[] = []
  if (limited) {
    lines.push('Missing evidence · /obs view data_quality')
    actions.push({ label: 'Data quality', command: 'view data_quality' })
  }
  // Native step prices are only in the snapshot, outside the engine's hotspots view.
  const prices = snap.patterns.hotspots
  if (!Array.isArray(prices)) {
    const costs = costRanking(prices.costliest?.filter(r => (number(r.usd) ?? -1) >= 0))
    if (costs) lines.push(language === 'zh-CN' ? costs.replace(/^Highest cost\b/, tr(language, 'Highest cost')) : costs)
  }
  if (snap.availability?.hotspots?.status !== 'unavailable') {
    lines.push('Step rankings · /obs view hotspots')
    actions.push({ label: 'Hotspots', command: 'view hotspots' })
  }
  if (lines.length) sections.push({
    title: tr(language, unavailable ? 'Patterns unavailable' : limited ? 'Partial data' : sections.length ? 'Explore' : 'Patterns'),
    lines: lines.map(line => tr(language, line)),
    ...(actions.length ? { actions } : {}),
  })
  return sections
}

/** Compatibility with saved snapshots from before ranked insights. */
function legacySections(snap: Snapshot): PatternSection[] {
  const all = describe(snap.patterns)
  const visible = all.filter(s => s.lines.length)
  const missing = all.filter(s => snap.availability?.[s.key]?.status === 'unavailable')
  if (!visible.length) return [{ title: 'Patterns', lines: [missing.length
    ? 'Patterns unavailable: required evidence was not recorded. /obs view data_quality'
    : 'No patterns found.'], ...(missing.length ? { actions: [{ label: 'Data quality', command: 'view data_quality' }] } : {}) }]
  const sections: PatternSection[] = visible.map(({ title, lines }) => ({ title, lines }))
  if (missing.length) sections.push({
    title: 'Unavailable', lines: [missing.map(s => s.title).join(', '), '/obs view data_quality'],
    actions: [{ label: 'Data quality', command: 'view data_quality' }],
  })
  return sections
}
