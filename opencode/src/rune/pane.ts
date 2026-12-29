import { uiText, type Language } from '../shared/language.js'
import { caption as label } from '../ui-language.js'
import ui from '@opencode/ui'
import { agentFailureTone, comparisonTone, healthRowLabel, healthRowTone, type Tone } from '../presentation.js'
import { comparisonSummary } from '../shared/comparison-summary.js'
import { issueCursorKeys, statusIcon } from '../shared/display.js'
import { duration, failures, issueActions, latestPhaseLabel, metricName, qualitySummary, quantity, safeText, sections } from '../tui-model.js'
import type { Issue, Snapshot } from '../types.js'
import { desktopFinding, desktopMetrics, desktopReading } from '../gui-diagnostics-model.js'
import { priorityIndex } from '../shared/tui-widgets.js'
import { paneCharts, type ChartHover } from './charts.js'
export type { ChartHover }

/** An unset issue opens the first finding. Null means the user collapsed it. */
export type PaneDetails = { health?: boolean; issue?: string | null }
type Options = {
  lang?: Language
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
  bindIssue?(commands: ReturnType<typeof issueActions>): void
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
const button = (opts: Options, caption: string, args: string, key?: string) =>
  ui.button({ text: label(opts.lang, caption), variant: key === 'E' ? 'primary' : 'neutral', size: 'small',
    help: key && label(opts.lang, caption) + ' · ' + key, disabled: opts.busy, onPress: () => opts.run(args) })

function issueBody(issue: Issue, index: number, finding: ReturnType<typeof desktopFinding>, opts: Options, summary: boolean) {
  const { tip, steps, details } = finding
  const commands = issueActions(issue, index, steps[0], opts.live)
  // Register only the rendered actions. A collapsed or disappeared issue
  // must never leave a shortcut pointing at another finding.
  if (!opts.busy) opts.bindIssue?.(commands)
  const body: UiNode[] = []
  if (tip) body.push(text(tip))
  if (!summary) {
    if (issue.evidence) body.push(text(issue.evidence, { mono: true, size: 12, selectable: true }))
    for (const line of details) body.push(detail(line))
  }
  const actions = (summary ? steps.slice(0, 1) : steps).map((step, i) => button(opts, 'Step ' + step, 'step ' + step, i === 0 ? 'E' : undefined))
  actions.push(button(opts, 'Ask AI', commands.analyze, 'I'))
  if (commands.preview) actions.push(button(opts, 'Preview fix', commands.preview, 'A'))
  if (summary && opts.openIssues) actions.push(ui.button({ size: 'small', text: label(opts.lang, 'View issues and evidence'), variant: 'ghost', onPress: opts.openIssues }))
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

function issues(snap: Snapshot, opts: Options, summary: boolean): UiNode[] {
  const total = snap.counts.issues ?? snap.issues.length
  const nodes: UiNode[] = [heading(label(opts.lang, summary && total ? 'Top issue' : 'Issues') + (total ? ' · ' + total + (summary ? opts.lang === 'zh-CN' ? ' 项' : ' total' : '') : ''))]
  if (!snap.issues.length) nodes.push(detail(label(opts.lang, snap.availability?.issues?.status === 'unavailable'
    ? 'Issues unavailable. Required evidence was not recorded.' : 'No observed issues.')))
  const lead = priorityIndex(snap.issues)
  const shown = summary ? snap.issues.slice(lead, lead + 1) : snap.issues
  const keys = issueCursorKeys(shown)
  shown.forEach((issue, i) => {
    const index = summary ? lead : i
    const finding = desktopFinding(issue, index, opts.live, opts.lang)
    const { tone, steps, title, mark } = finding
    const key = keys[i]!
    const widgetKey = stableKey(summary ? 'obs-top-issue-' : 'obs-issue-', key)
    const open = summary || (opts.details?.issue === undefined ? index === lead : opts.details.issue === key)
    const fill = !open ? 'surface-1' : tone === 'danger' ? 'status-danger-bg' : tone === 'success' ? 'status-success-bg' : 'status-warning-bg'
    const body = () => issueBody(issue, index, finding, opts, summary)
    nodes.push(ui.col({ key: widgetKey, w: 'full', gap: 6, pad: 10, radius: 8, fill }, [
      // Keep the finding in a wrapping label, outside the native single-line header.
      text(mark + ' ' + title, { color: ink[tone], weight: 'semibold' }),
      summary ? body() : ui.collapsible({
        key: widgetKey + '-details',
        w: 'full', title: label(opts.lang, 'Details'), label: (opts.lang === 'zh-CN' ? '详情 · ' : 'Details for ') + title, open, size: 'small', ghost: true,
        badge: steps.length ? uiText(opts.lang, quantity(steps.length, 'step')) : undefined,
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
    const label = opts.lang === 'zh-CN' ? count + ({ danger: ' 项需关注', warning: ' 项警告', success: ' 项正常', neutral: ' 项未评估' }[tone]) : tone === 'danger' ? quantity(count, 'alert') : tone === 'warning' ? quantity(count, 'warning')
      : count + (tone === 'success' ? ' good' : ' unrated')
    return [{ tone, label: (statusIcon(tone) || '—') + ' ' + label }]
  })
  const open = !!opts.details?.health
  const children = open ? checks.map(({ check, tone }) => {
    const name = metricName(check.metric).replace(/^./, ch => ch.toUpperCase())
    const value = tone === 'neutral' ? '' : ' ' + desktopReading(snap, check)
    return ui.col({ w: 'full', gap: 2, py: 4 }, [
      text(label(opts.lang, name) + value + ' · ' + label(opts.lang, healthRowLabel(snap, check)), { weight: 'medium', color: ink[tone] }),
      ...(check.detail ? [detail(check.detail)] : []),
    ])
  }) : []
  const nodes = [ui.collapsible({
    key: 'obs-health', w: 'full', title: label(opts.lang, 'Health'), open, size: 'small', help: label(opts.lang, 'Toggle health details'),
    label: [label(opts.lang, 'Health'), ...counts.map(item => item.label)].join(' · '),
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
      heading(label(opts.lang, 'Before and after')), text(comparisonSummary(snap.auto_fix_comparison), { color: ink[comparisonTone(status)] }),
    ]))
  }
  nodes.push(...issues(snap, opts, true))
  if (snap.health.length) nodes.push(health(snap, opts))
  nodes.push(heading(label(opts.lang, 'Session')))
  const items = desktopMetrics(snap, opts.lang)
  // Equal, paired cells avoid clipped labels in docked panels.
  const columns = opts.width >= 580 ? 4 : opts.width < 252 ? 1 : 2
  nodes.push(ui.col({ w: 'full', gap: 6, cols: columns }, items.map(item => {
    const cells = [detail(label(opts.lang, item.label)), text(item.value, { size: 17, weight: 'semibold', tabular: true,
      color: item.tone === 'info' ? 'text-strong' : ink[item.tone] })]
    if (item.detail) cells.push(item.detailTone ? text(item.detail, { size: 12, color: ink[item.detailTone] }) : detail(item.detail))
    return ui.col({ w: 'full', gap: 2, px: 9, py: 7, fill: 'surface-1', radius: 7 }, cells)
  })))
  const quality = qualitySummary(snap, opts.lang)
  if (quality) nodes.push(row([ui.text(quality, { size: 12, color: 'status-warning', wrap: true }), button(opts, 'Details', 'view data_quality')]))
  return nodes
}

function agents(snap: Snapshot, opts: Options) {
  let boundSpawn = false
  return snap.agents.map(agent => {
    const failed = agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors
    const tone = agentFailureTone(agent)
    const body = [heading(agent.label + (agent.type ? ' · ' + agent.type : '')),
      text(uiText(opts.lang, [quantity(agent.steps, 'step'), quantity(agent.tokens, 'token'), quantity(agent.tool_calls, 'tool'), duration(agent.duration_s)].join(' · ')))]
    if (failed !== 0 || agent.unknown_outcomes) {
      body.push(text([statusIcon(tone), failures(failed, agent.unknown_outcomes, opts.lang)].filter(Boolean).join(' '), { size: 12, color: ink[tone] }))
    }
    if (agent.description) body.push(detail(agent.description))
    const step = agent.spawned_by_step
    if (step != null && Number.isSafeInteger(step) && step >= 0) {
      const key = boundSpawn ? undefined : 'G'
      boundSpawn = true
      body.push(button(opts, label(opts.lang, 'Spawned at step') + ' ' + step, 'step ' + step, key))
    }
    return ui.col({ w: 'full', gap: 4 }, body)
  })
}

export function renderPane(snap: Snapshot, tab: number, opts: Options): UiNode[] {
  const nodes: UiNode[] = []
  if (tab === 0) nodes.push(...overview(snap, opts))
  if (tab === 2) nodes.push(...issues(snap, opts, false))
  if (tab === 6) nodes.push(row([
    ui.button({ text: label(opts.lang, opts.errorsOnly ? 'Show all' : 'Errors only'), pressed: opts.errorsOnly, size: 'small', onPress: opts.toggleErrors }),
    button(opts, 'Full timeline', 'timeline'),
  ]))
  if (tab === 0) nodes.push(heading(label(opts.lang, 'Activity')))
  nodes.push(...paneCharts(snap, tab, opts))
  if (tab === 0) {
    const phase = latestPhaseLabel(snap, opts.lang)
    if (phase) nodes.push(detail(phase))
  }
  if (tab === 4) nodes.push(...agents(snap, opts))
  for (const section of sections(snap, tab, 0, 'desktop', opts.errorsOnly, opts.lang)) {
    const lines = section.lines.map((line, index) => {
      const step = section.stepAt?.[index]
      if (step === undefined) return line.startsWith('  ') ? detail(line.trimStart()) : text(line)
      return ui.col({
        w: 'full', pad: 7, radius: 6, fill: 'surface-1', hover: 'surface-hover', focusable: true, disabled: opts.busy,
        help: label(opts.lang, 'Inspect step') + ' ' + step, onPress: () => opts.run('step ' + step),
      }, [text(line, { color: ink[section.stepTone?.[index] ?? 'info'], weight: 'medium' })])
    })
    if (section.citations?.length) lines.push(row(section.citations.map(step => button(opts, 'Step ' + step, 'step ' + step))))
    if (section.actions?.length) lines.push(row(section.actions.map(action => button(opts, action.label, action.command))))
    nodes.push(ui.col({ w: 'full', gap: 6 }, [heading(label(opts.lang, section.title)), ...lines]))
  }
  return nodes
}
