import ui from '@opencode/ui'
import { agentFailureTone, comparisonTone, healthRowLabel, healthRowTone, metricTone, type Tone } from '../presentation.js'
import { comparisonSummary } from '../shared/comparison-summary.js'
import { issueLabel, statusIcon } from '../shared/display.js'
import { duration, failures, issueActions, issueDetails, issueSteps, latestPhaseLabel, metricName, metrics, qualitySummary, quantity, safeText, sections } from '../tui-model.js'
import type { Issue, Snapshot } from '../types.js'
import { paneCharts, type ChartHover } from './charts.js'
export type { ChartHover }

/** An unset issue opens the first finding. Null means the user collapsed it. */
export type PaneDetails = { health?: boolean; issue?: string | null }
type Options = {
  width: number
  live: boolean
  busy: boolean
  errorsOnly: boolean
  details?: PaneDetails
  setDetails(change: PaneDetails): void
  hover?: ChartHover
  setHover?(hover?: ChartHover): void
  toggleErrors(): void
  run(args: string): void
  openIssues?(): void
}

const ink: Record<Tone, ui.Color> = {
  neutral: 'text-weak', success: 'status-success', warning: 'status-warning',
  danger: 'status-danger-strong', info: 'text-interactive', agent: 'text-strong',
}
const text = (value: string, props: UiTextProps = {}) =>
  ui.text(safeText(value), { w: 'full', size: 13, wrap: true, color: 'text-base', ...props })
const heading = (value: string) => text(value, { weight: 'semibold', color: 'text-strong' })
const detail = (value: string) => text(value, { size: 12, color: 'text-weak' })
const row = (children: UiNode[]) => ui.row({ w: 'full', wrap: true, align: 'center', gap: 6 }, children)
const button = (opts: Options, caption: string, args: string) =>
  ui.button({ text: caption, size: 'small', disabled: opts.busy, onPress: () => opts.run(args) })

function issueBody(issue: Issue, index: number, steps: number[], opts: Options, summary: boolean) {
  const commands = issueActions(issue, index, steps[0], opts.live)
  const body: UiNode[] = []
  const tip = issue.suggestion || issue.why
  if (tip) body.push(text(tip))
  if (!summary) {
    if (issue.evidence) body.push(text(issue.evidence, { mono: true, size: 12, selectable: true }))
    for (const line of issueDetails(issue)) body.push(detail(line))
  }
  const actions = (summary ? steps.slice(0, 1) : steps).map(step => button(opts, 'Step ' + step, 'step ' + step))
  actions.push(button(opts, 'Ask AI', commands.analyze))
  if (commands.preview) actions.push(button(opts, 'Preview fix', commands.preview))
  if (summary && opts.openIssues) actions.push(ui.button({ size: 'small', text: 'Issues', variant: 'ghost', onPress: opts.openIssues }))
  body.push(row(actions))
  return ui.col({ w: 'full', gap: 6 }, body)
}

// Compact, deterministic widget key so Rune reconciles reordered findings by identity.
function stableKey(prefix: string, value: string) {
  let a = 0x811c9dc5, b = 0x9e3779b9
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    a = Math.imul(a ^ code, 0x01000193)
    b = Math.imul(b ^ (code + i), 0x85ebca6b)
  }
  return prefix + (a >>> 0).toString(36) + '-' + (b >>> 0).toString(36)
}

// Rollups rewrite their counts and step ranges as Watch collects more evidence.
// Keep the query or path for independent calls that began on the same step.
function issueIdentity(issue: Issue, firstStep: number | undefined) {
  const { kind, evidence } = issue
  // Recovery changes the advice, not the failure that the user is inspecting.
  const category = issue.category === 'recovered_error' ? 'tool_errors' : issue.category
  let title = category === 'cascade' ? '' : issue.title.replace(/ \(\d+×\)$/, '')
  if (category === 'system_error') title = title.replace(/^(?:Frequent system errors|System error): /, '')
  let detail = issue.detail
  switch (category) {
    case 'fruitless': case 'oversized_output': case 'stalled_plan': case 'unvalidated_writes':
    case 'compaction_grew': case 'compaction_premature': case 'edit_thrash': case 'cascade':
      detail = ''
      break
    case 'blind_retry':
      detail = detail.replace(/^\d+ of \d+ identical attempts failed — /, '')
      break
    case 'redundant_reread':
      detail = detail.replace(/ re-read \d+×(?: with no write or compaction in between \(steps [\d, ]+\)|.*…)$/, '')
      break
  }
  return JSON.stringify([kind, category, title, firstStep, evidence, detail])
}

function issues(snap: Snapshot, opts: Options, summary: boolean): UiNode[] {
  const total = snap.counts.issues ?? snap.issues.length
  const nodes: UiNode[] = [heading((summary && total ? 'Top issue' : 'Issues') + (total ? ' · ' + total + (summary ? ' total' : '') : ''))]
  if (!snap.issues.length) nodes.push(detail(snap.availability?.issues?.status === 'unavailable'
    ? 'Issues unavailable. Required evidence was not recorded.' : 'No observed issues.'))
  const shown = summary ? snap.issues.slice(0, 1) : snap.issues
  const occurrences = new Map<string, number>()
  shown.forEach((issue, index) => {
    const tone = issue.kind === 'error' ? 'danger' : 'warning'
    const steps = [...new Set(issueSteps(issue))]
    const title = safeText(issueLabel(issue, index, opts.live))
    const identity = issueIdentity(issue, steps[0])
    const occurrence = occurrences.get(identity) ?? 0
    occurrences.set(identity, occurrence + 1)
    const key = occurrence + ':' + identity
    const widgetKey = stableKey(summary ? 'obs-top-issue-' : 'obs-issue-', key)
    const open = summary || (opts.details?.issue === undefined ? index === 0 : opts.details.issue === key)
    const fill = !open ? 'surface-1' : tone === 'danger' ? 'status-danger-bg' : 'status-warning-bg'
    const body = () => issueBody(issue, index, steps, opts, summary)
    nodes.push(ui.col({ key: widgetKey, w: 'full', gap: 6, pad: 10, radius: 8, fill }, [
      // Keep the finding in a wrapping label, outside the native single-line header.
      text(statusIcon(tone) + ' ' + title, { color: tone === 'danger' ? ink.danger : 'text-strong', weight: 'semibold' }),
      summary ? body() : ui.collapsible({
        key: widgetKey + '-details',
        w: 'full', title: 'Details', label: 'Details for ' + title, open, size: 'small', ghost: true,
        badge: steps.length ? quantity(steps.length, 'step') : undefined,
        onToggle: event => opts.setDetails({ issue: event.open ? key : null }),
      }, open ? [body()] : []),
    ]))
  })
  if (!summary || (!opts.openIssues && total)) {
    const footer = [button(opts, 'All issues', 'issues')]
    if (total) footer.push(button(opts, 'Export JSON', 'issue_export'))
    nodes.push(row(footer))
  }
  return nodes
}

function health(snap: Snapshot, opts: Options) {
  const checks = snap.health.map(check => ({ check, tone: healthRowTone(snap, check) }))
  const counts = (['danger', 'warning', 'success', 'neutral'] as const).flatMap(tone => {
    const count = checks.filter(item => item.tone === tone).length
    if (!count) return []
    const label = tone === 'danger' ? quantity(count, 'alert') : tone === 'warning' ? quantity(count, 'warning')
      : count + (tone === 'success' ? ' good' : ' unrated')
    return [{ tone, label: (statusIcon(tone) || '—') + ' ' + label }]
  })
  const open = !!opts.details?.health
  const children = open ? checks.map(({ check, tone }) => {
    const name = metricName(check.metric).replace(/^./, ch => ch.toUpperCase())
    const value = tone === 'neutral' ? '' : ' ' + check.label
    return ui.col({ w: 'full', gap: 2, py: 4 }, [
      text(name + value + ' · ' + healthRowLabel(snap, check), { weight: 'medium', color: ink[tone] }),
      ...(check.detail ? [detail(check.detail)] : []),
    ])
  }) : []
  const nodes = [ui.collapsible({
    key: 'obs-health', w: 'full', title: 'Health', open, size: 'small', help: 'Toggle health details',
    label: ['Health', ...counts.map(item => item.label)].join(' · '),
    onToggle: event => opts.setDetails({ health: event.open }),
  }, children)]
  if (!open) nodes.push(row(counts.map(({ label, tone }) => ui.text(label, { size: 12, color: ink[tone], weight: 'medium' }))))
  return ui.col({ w: 'full', gap: 4 }, nodes)
}

function overview(snap: Snapshot, opts: Options) {
  const nodes: UiNode[] = []
  if (snap.auto_fix_comparison) {
    const { status } = snap.auto_fix_comparison
    nodes.push(ui.col({ w: 'full', gap: 4, pad: 10, radius: 8, fill: 'surface-1' }, [
      heading('Before and after'), text(comparisonSummary(snap.auto_fix_comparison), { color: ink[comparisonTone(status)] }),
    ]))
  }
  nodes.push(...issues(snap, opts, true))
  if (snap.health.length) nodes.push(health(snap, opts))
  const items = metrics(snap)
  if (!items.some(item => item.label === 'Cost')) items.push({ label: 'Cost', value: '—', detail: 'Not reported' })
  // Equal, paired cells avoid clipped labels in docked panels.
  const columns = opts.width >= 580 ? 4 : opts.width < 252 ? 1 : 2
  nodes.push(ui.col({ w: 'full', gap: 6, cols: columns }, items.map(item => {
    const tone = metricTone(snap, item.label)
    const value = item.label === 'Cache efficiency' && tone === 'neutral' ? '—' : item.value
    const cells = [detail(item.label), text(value, { size: 17, weight: 'semibold', tabular: true,
      color: item.label === 'Tools' || tone === 'info' ? 'text-strong' : ink[tone] })]
    if (item.detail) cells.push(item.label === 'Tools' ? text([statusIcon(tone), item.detail].filter(Boolean).join(' '), {
      size: 12, color: ink[tone],
    }) : detail(item.detail))
    return ui.col({ w: 'full', gap: 2, px: 9, py: 7, fill: 'surface-1', radius: 7 }, cells)
  })))
  const quality = qualitySummary(snap)
  if (quality) nodes.push(row([ui.text(quality, { size: 12, color: 'status-warning', wrap: true }), button(opts, 'Details', 'view data_quality')]))
  const phase = latestPhaseLabel(snap)
  if (phase) nodes.push(detail(phase))
  return nodes
}

function agents(snap: Snapshot, opts: Options) {
  return snap.agents.map(agent => {
    const failed = agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors
    const tone = agentFailureTone(agent)
    const body = [heading(agent.label + (agent.type ? ' · ' + agent.type : '')),
      text([quantity(agent.steps, 'step'), quantity(agent.tokens, 'token'), quantity(agent.tool_calls, 'tool'), duration(agent.duration_s)].join(' · '))]
    if (failed !== 0 || agent.unknown_outcomes) {
      body.push(text([statusIcon(tone), failures(failed, agent.unknown_outcomes)].filter(Boolean).join(' '), { size: 12, color: ink[tone] }))
    }
    if (agent.description) body.push(detail(agent.description))
    const step = agent.spawned_by_step
    if (step != null && Number.isSafeInteger(step) && step >= 0) body.push(button(opts, 'Spawned at step ' + step, 'step ' + step))
    return ui.col({ w: 'full', gap: 4 }, body)
  })
}

export function renderPane(snap: Snapshot, tab: number, opts: Options): UiNode[] {
  const nodes: UiNode[] = []
  if (tab === 0) nodes.push(...overview(snap, opts))
  if (tab === 2) nodes.push(...issues(snap, opts, false))
  if (tab === 6) nodes.push(row([
    ui.button({ text: opts.errorsOnly ? 'Show all' : 'Errors only', pressed: opts.errorsOnly, size: 'small', onPress: opts.toggleErrors }),
    button(opts, 'Full timeline', 'timeline'),
  ]))
  nodes.push(...paneCharts(snap, tab, opts))
  if (tab === 4) nodes.push(...agents(snap, opts))
  for (const section of sections(snap, tab, 0, 'desktop', opts.errorsOnly)) {
    const lines = section.lines.map((line, index) => {
      const step = section.stepAt?.[index]
      if (step === undefined) return line.startsWith('  ') ? detail(line.trimStart()) : text(line)
      return ui.col({
        w: 'full', pad: 7, radius: 6, fill: 'surface-1', hover: 'surface-hover', focusable: true, disabled: opts.busy,
        help: 'Inspect step ' + step, onPress: () => opts.run('step ' + step),
      }, [text(line, { color: ink[section.stepTone?.[index] ?? 'info'], weight: 'medium' })])
    })
    if (section.citations?.length) lines.push(row(section.citations.map(step => button(opts, 'Step ' + step, 'step ' + step))))
    if (section.actions?.length) lines.push(row(section.actions.map(action => button(opts, action.label, action.command))))
    nodes.push(ui.col({ w: 'full', gap: 6 }, [heading(section.title), ...lines]))
  }
  return nodes
}
