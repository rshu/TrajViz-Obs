import { localizedIssue, tr, uiText, type Language } from '../../shared/language'
// The live pane: `$.ui.open({ id: 'obs' })`, drawn by the `Pane` render hook
// in register.tsx from the latest snapshot. A tab bar of plain Buttons with
// hotkeys `1`–`7` (writing `paneTab`), an action row (`r` refresh, `w`
// watch, `d` dashboard, `f` expand, `x` close), the open tab's body sized to
// `e.props.bodyColumns`, and a footer naming the snapshot. `placePane` and
// `renderPane` are function declarations taking `$` (validate follows `$`
// across an import only into one); state is reached through state.ts.
import type { EngineInterface, HookFailure, PaneOpenArgs, PluginOptions, RenderElement, RenderInput, SessionUsage, Timer, UiKeyInput, UiOpenResult } from 'claude-code'
import type { Dashboards, EmptySnapshot, Flags, SavedPane, Snapshot } from '../../types'
import { EMPTY_TEXT } from '../commands/overview'
import { dismissPane, paneProblem, refreshPane, returnToLive } from '../commands/pane'
import { runSelectedCommand, runSnapshotCommand } from '../lib/actions'
import { displayText, failureSummary, fmtCompact, fmtInt, fmtPct, fmtTime, qualitySummary, quantity, unavailableView, watchLabel } from '../lib/format'
import { isEmpty } from '../lib/snapshot'
import { toggleWatch, writePaneTab } from '../lib/state'
import { reportTelemetry, telemetryConsentAtStart, type OutcomeTracker } from '../lib/telemetry'
import {
  activeViewDetail,
  citationPicker,
  clearInspection,
  inspectionMode,
  issueLink,
  issuesBody,
  overviewActions,
  priorityIssue,
  revealTop,
  showStep,
  showView,
  timelineBody,
  type Inspection,
} from './inspection'
import { patternSections } from '../../shared/patterns'
import { displayWidth } from '../../shared/terminal-tables'
import {
  activityDirection, activityRows, cellWidth, clipCells, contextTone, findingSignal, horizontalRule,
  lineGaugeParts, PANE_TABS, panePercent, paneTabs, priorityIndex, sessionReadings, shortcutRows,
} from '../../shared/tui-widgets'
import {
  ContextBlock,
  Comparison,
  HealthChips,
  issueColor,
  MdTable,
  PaneMetrics,
  PaneTrends,
  PhaseRibbon,
  recordedFill,
  SectionHeading,
  SessionSummary,
  Swimlane,
  ToolBars,
  WarningsLine,
  type Els,
} from './widgets'

/** The pane's id: its `ui.render` requestId, what `$.ui.close` names. */
export const PANE_ID = 'obs'

/** Its tab's label while other panes are open. */
export const PANE_TITLE = 'obs'

/** The body columns asked for when docked beside a fullscreen transcript. */
export const DOCK_COLUMNS = 56

/** The body rows asked for when seated inline above the prompt. */
export const INLINE_ROWS = 14

/** Below this many body columns the overview points to the full dashboard. */
export const NARROW_COLUMNS = 48

/** The tabs by hotkey: `1` Overview … `7` Timeline. */
export const TABS: readonly string[] = PANE_TABS

export const NO_SNAPSHOT_TEXT = 'No snapshot yet: press r or run /obs.'
export const DRAG_TEXT = 'Open Dashboard for detailed charts.'

/** Live engine figures must not leave the whole pane waiting for an RPC. */
export const PANE_USAGE_TIMEOUT_MS = 500

/** The pane as the hook sees it, on whichever surface. */
export type PaneEvent = RenderInput<'Pane'>

/** Captured figures suffice; live Context reads can also include the breakdown. */
export type PaneUsage = Partial<Pick<SessionUsage, 'context'>> & Pick<NonNullable<Snapshot['engine_usage']>, 'cost'>

/** What the render hook hands `renderPane` beyond the state: the options (for a refresh) and the engine's usage. */
export type PaneExtras = {
  language?: Language
  options: PluginOptions
  selected: SavedPane | null
  inspection: Inspection
  phase?: string
  colorless?: boolean
  /** `$.session.usage()`, with the breakdown on the Context tab; null where the session has none. */
  usage: PaneUsage | null
}

/** How many issues the overview tab lists; the Issues tab lists them all. */
const OVERVIEW_ISSUES = 3

/** Rows a table of agents or timeline steps shows before counting the rest. */
const TABLE_ROWS = 20

const AGENT_COLUMNS = ['label', 'type', 'steps', 'tokens', 'tool_calls', 'errors', 'duration_s', 'cache_pct'] as const
const FILE_COLUMNS = ['file', 'reads', 'writes'] as const

/**
 * Opens the pane (or retitles it when open): docked `DOCK_COLUMNS` wide
 * beside a fullscreen transcript, else inline `INLINE_ROWS` tall; `focus`
 * asks for the keyboard. Answers the engine's result, with its reason when
 * the surface cannot draw it yet.
 */
export async function placePane($: EngineInterface, opts: { focus?: boolean; inline: boolean }): Promise<UiOpenResult> {
  const args: PaneOpenArgs = { id: PANE_ID, title: PANE_TITLE }
  if (opts.focus) args.focus = true
  if (opts.inline) args.rows = INLINE_ROWS
  else args.columns = DOCK_COLUMNS
  return $.ui.open(args)
}

/** Re-seat the same pane. Its selected session, tab, and snapshot stay intact. */
async function resizePane($: EngineInterface, options: PluginOptions, expanded: boolean, inline: boolean): Promise<void> {
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  let outcome: 'success' | 'error' = 'error'
  try {
    const result = expanded
      ? await placePane($, { focus: true, inline })
      : await $.ui.open({ id: PANE_ID, title: PANE_TITLE, focus: true, placement: 'full' })
    if (result.isPlaced) outcome = 'success'
    else $.ui.toast(result.reason)
  } finally {
    void reportTelemetry($, options, 'pane.expand', outcome, Date.now() - started, consentAtStart)
  }
}

/** Live usage, with a Context breakdown; the captured figures keep a delayed host usable. */
export async function paneUsage($: EngineInterface, tab: number, fallback: PaneUsage | null = null): Promise<PaneUsage | null> {
  let timer: Timer | undefined
  const expired = new Promise<PaneUsage | null>(resolve => {
    timer = $.clock.after(PANE_USAGE_TIMEOUT_MS, () => resolve(fallback))
  })
  try {
    const live = tab === 6 ? $.session.usage({ breakdown: 'summary' }) : $.session.usage()
    const usage = await Promise.race([live.catch(() => fallback), expired])
    if (!usage?.cost || usage === fallback) return usage
    return { ...usage, cost: { ...usage.cost, source: 'estimate' } }
  } catch {
    return fallback
  } finally {
    timer?.cancel()
  }
}

/** A failed drawing still offers recovery without repeating the state reads that failed. */
export function renderPaneFailure($: EngineInterface, e: PaneEvent, error: HookFailure, options: PluginOptions, language?: Language): RenderElement {
  const { Box, Button, Text } = $.ui.resolve(e)
  const t = (label: string) => tr(language, label)
  $.ui.log(`obs pane: ${error.kind}${error.message ? `: ${error.message.slice(0, 2000)}` : ''}`, { to: 'debug' })
  return (
    <Box flexDirection="column" gap={1} borderStyle="round" borderColor="warning" paddingX={1}>
      <Text color="warning" weight="semibold">{t('Unable to draw the obs pane.')}</Text>
      <Text dimColor>{language === 'zh-CN' ? '请重试绘制，或运行 /obs dashboard 查看完整视图。' : 'Retry the drawing, or run /obs dashboard for the full view.'}</Text>
      <Box flexDirection="row" columnGap={2}>
        <Button key="retry" label={t('Retry')} hotkey="r" variant="primary" plain onPress={() => $.ui.invalidate('ui.render')}>
          <Text color="permission" weight="semibold">{t('Retry')}</Text>
        </Button>
        <Button key="close" label={t('Close')} hotkey="x" role="dismiss" plain onPress={() => closeFromPane($, options)} />
      </Box>
    </Box>
  )
}

// --- tab bodies -------------------------------------------------------------

type Body = PaneExtras & { els: Els; e: PaneEvent; snap: Snapshot; columns: number; pinned: boolean; expanded: boolean }

/** The same step that sets a scale is the target of the row's shortcut.
 * Returning from a peak restores Overview, even if that step also has an issue. */
function activityBody($: EngineInterface, b: Body): RenderElement | null {
  const { els, language, snap, columns, colorless } = b
  const { Box, Text, Button } = els
  const focused = b.e.props.isFocused
  const rows = activityRows(snap, columns - (focused ? 3 : 0), colorless, language)
  const insights = language === 'zh-CN' ? snap.patterns.insights_zh ?? snap.patterns.insights : snap.patterns.insights
  const first = insights?.[0]
  const example = first && (b.e.props.scroll.bodyRows >= 21 || !rows.length)
    ? displayText(first.evidence || first.title).replace(/\s+/g, ' ').trim() : ''
  if (!rows.length && !example) return null
  const badge = rows.length && columns >= 36 ? activityDirection(language, colorless) : ''
  const patternKey = '4: ' + tr(language, 'Patterns') + '  '
  const roomy = b.e.props.scroll.bodyRows >= 29 && !snap.auto_fix_comparison
  const patternText = first && (roomy || displayWidth(example) > columns - displayWidth(patternKey) - 1)
    ? displayText(first.title).replace(/\s+/g, ' ') : example
  return <Box key="activity" flexDirection="column">
    <SectionHeading els={els} title={tr(language, 'Activity')} width={columns} right={badge} colorless={colorless} />
    {rows.map(({ kind, chart, label, peak, step }) => {
      const time = kind === 'time'
      const line = <Text wrap="truncate-end"><Text dimColor>{label + ' '}</Text><Text color={time ? 'permission' : 'success'}>{chart}</Text>{' ' + peak}</Text>
      if (!focused) return line
      return <Button key={'peak:' + kind} hotkey={time ? 't' : 'u'} plain
        label={`${label.trim()} · ${tr(language, 'Step ' + step)}`}
        onPress={() => showStep($, b, step, -1, undefined, 1)}>{line}</Button>
    })}
    {patternText && first ? <Button key="activity-pattern" plain label={tr(language, 'Patterns')} onPress={() => selectTab($, 4, b)}>
      <Box flexDirection="column" marginTop={roomy ? 1 : 0}>
        <Text wrap="truncate-end"><Text color="permission" weight="semibold">{patternKey}</Text>{patternText}</Text>
        {roomy && example !== patternText ? <Text wrap="wrap">{clipCells(example, columns * 2 - 4, colorless)}</Text> : null}
        {roomy && first.action ? <Text dimColor wrap="wrap">{clipCells(displayText(first.action), columns * 2 - 4, colorless)}</Text> : null}
      </Box>
    </Button> : null}
  </Box>
}

/** The dock answers what to check next. Expand for the complete breakdown. */
function overviewBody($: EngineInterface, b: Body): RenderElement {
  const { els, e, snap, columns, usage, colorless, pinned } = b
  const { Box, Button, Text } = els
  const short = e.props.scroll.bodyRows < 21
  const tiny = e.props.scroll.bodyRows < 12
  const summary = e.surface === 'terminal' && !b.expanded
  const shown = tiny ? 1 : short ? 2 : OVERVIEW_ISSUES
  const issues = snap.counts.issues ?? snap.issues.length
  const lead = priorityIndex(snap.issues)
  const first = snap.issues[lead] && localizedIssue(b.language, snap.issues[lead]!)
  const visible = [lead, ...snap.issues.keys()].filter((index, i) => !i || index !== lead).slice(0, shown)
  const next = first && findingSignal(first, colorless, b.language).tip
  const focusFirst = e.surface === 'terminal' && !e.props.isFocused
  const quality = qualitySummary(snap, b.language)
  const partial = summary && quality === '! ' + tr(b.language, 'Partial data')
  // Claude Code reserves 'q' in fullscreen panes; bind Data quality to 'v' instead.
  const qualityAction = partial ? <Button key="data-quality" hotkey="v" label={tr(b.language, 'Partial data')}
    dimColor plain onPress={() => showView($, b, 'data_quality', 'Data quality', 1)} /> : undefined
  const title = displayText(snap.title ?? '').replace(/\s+/g, ' ').trim()
  const identity = !pinned && (!short || (summary && e.props.scroll.bodyRows >= 16))
  // Both the full grid and the compact token line include cache
  // efficiency, even when it is unknown.
  const health = snap.health.filter(row => {
    if (/^cache[ _]efficiency$/i.test(row.metric)) return false
    if (row.status === 'unavailable' || /^(?:n\/a|unknown|\?)?$/i.test(row.label.trim())) return true
    if (/^tool[ _]success$/i.test(row.metric)) return short || columns < 56
    if (/^errors$/i.test(row.metric) && row.label === String(snap.tools.failed)) return false
    return !/^context$/i.test(row.metric)
  })
  const count = first && columns < 84 ? (b.language === 'zh-CN' ? fmtInt(issues) + ' 个问题' : quantity(issues, 'issue')) : ''
  const label = title ? tr(b.language, 'Live') + ' · ' + title : tr(b.language, 'Live session')
  const issueTextCols = Math.max(1, (columns - 2) * (tiny ? 1 : short ? 2 : 3) - 5)
  const findings = first && summary ? priorityIssue($, b, columns, !focusFirst, e.props.scroll.bodyRows)
    : first ? <Box key="top-issues" flexDirection="column">
    {issueLink($, b, lead, true)}
    {next ? <Box paddingLeft={2}><Text wrap={tiny ? 'truncate-end' : 'wrap'}><Text dimColor>{tr(b.language, 'Try') + ': '}</Text>{clipCells(displayText(next).replace(/\s+/g, ' '), issueTextCols, colorless)}</Text></Box> : null}
    {visible.slice(1).map(index => issueLink($, b, index))}
    {focusFirst ? <Text dimColor>{tr(b.language, 'Ctrl+X Tab, then 3 for evidence')}</Text> : overviewActions($, b, visible, columns, identity ? undefined : issues)}
  </Box> : unavailableView(snap, 'issues')
    ? <Text color="warning" wrap="wrap">{tr(b.language, 'Issues unavailable: required evidence was not recorded.')}</Text>
    : <Text><Text color="success">{colorless ? '+ ' : '✓ '}</Text><Text dimColor>{tr(b.language, 'No observed issues.')}</Text></Text>
  return (
    <Box flexDirection="column" gap={short ? 0 : 1}>
      {Comparison({ els, snap, compact: short })}
      <Box flexDirection="column">
        {identity ? <Box flexDirection="row" justifyContent="space-between" columnGap={1} marginTop={summary && e.props.scroll.bodyRows >= 26 ? 1 : 0}>
          <Text dimColor wrap="truncate-end">{clipCells(label, count ? columns - displayWidth(count) - 4 : columns, colorless)}</Text>
          {count ? <Button key="all-issues" label={count} plain onPress={() => selectTab($, 3, b)}>
            <Text><Text weight="semibold">{count}</Text><Text color="permission">{colorless ? ' >' : ' ›'}</Text></Text>
          </Button> : null}
        </Box> : summary && count && issues > 1 ? <Box flexDirection="row" justifyContent="flex-end">
          <Button key="all-issues" label={count} plain onPress={() => selectTab($, 3, b)}>
            <Text><Text weight="semibold">{count}</Text><Text color="permission">{colorless ? ' >' : ' ›'}</Text></Text>
          </Button>
        </Box> : null}
        {findings}
      </Box>
      <Box flexDirection="column">
        {summary ? SessionSummary({ els, snap, language: b.language, usage: usage ?? undefined, columns, short, colorless, qualityAction }) : <Box flexDirection="column">
          {!short ? <SectionHeading els={els} title={tr(b.language, 'Session')} width={columns} colorless={colorless} /> : null}
          {PaneMetrics({ els, snap, language: b.language, usage: usage ?? undefined, columns, compact: short, colorless })}
          {!tiny && health.length ? HealthChips({ els, health, language: b.language, compact: short, brief: true }) : null}
        </Box>}
        {quality && !partial ? <Box flexDirection="row" columnGap={1} flexWrap="wrap">
          <Text color="warning" wrap="wrap">{quality}</Text>
          <Button key="data-quality" hotkey="v" label={tr(b.language, 'Data quality')} plain onPress={() => showView($, b, 'data_quality', 'Data quality', 1)} />
        </Box> : null}
      </Box>
      {summary && e.props.scroll.bodyRows >= 18 ? activityBody($, b) : null}
      {!summary && !short ? <Box flexDirection="column">
        {PaneTrends({ els, snap, columns, colorless, language: b.language, onPeak: focusFirst ? undefined : step => showStep($, b, step, -1, undefined, 1) })}
        {snap.phases.length && columns >= NARROW_COLUMNS ? <Box marginTop={1}>{PhaseRibbon({ els, language: b.language, phases: snap.phases, total: snap.swimlane.total_steps, columns, colorless, compact: true })}</Box> : null}
      </Box> : null}
      {WarningsLine({ els, warnings: snap.trajviz.warnings })}
      {!summary && !short && columns < NARROW_COLUMNS ? <Text dimColor>{tr(b.language, DRAG_TEXT)}</Text> : null}
    </Box>
  )
}

/** Keep the filename and deepest parent segments when a full path would wrap mid-name. */
function elidePath(file: string, budget: number): string {
  if (displayWidth(file) <= budget || !file.includes('/')) return file
  const parts = file.split('/')
  let tail = parts.at(-1) ?? file
  for (let i = parts.length - 2; i >= 0; i--) {
    const candidate = parts[i] + '/' + tail
    if (displayWidth(candidate) + 4 > budget) break
    tail = candidate
  }
  return displayWidth(tail) + 4 <= budget ? '.../' + tail : clipCells(tail, budget)
}

/** Tab 2: the totals, one bar per tool, the files touched and the skills used. */
function toolsBody($: EngineInterface, b: Body): RenderElement {
  const { els, snap, columns, colorless, language } = b
  const { Box, Text, Button } = els
  const { tools, files, skills } = snap
  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <SectionHeading els={els} title={tr(language, 'Tools')} width={columns} colorless={colorless} />
        <Text>{uiText(language, quantity(tools.calls, 'call')) + ' · ' + tr(language, 'Tool success') + ' ' + sessionReadings(snap).success + ' · '}
          <Text color={tools.failed ? 'error' : undefined}>{uiText(language, failureSummary(tools.failed, tools.unknown))}</Text>
        </Text>
      </Box>
      <Box flexDirection="column">
        {ToolBars({ els, language, byTool: tools.by_tool, width: columns, colorless })}
        {tools.calls > 0 && !unavailableView(snap, 'tool_usage') ? <Button key="tool-ranking" hotkey="v" plain
          label={tr(language, 'Full tool ranking')} onPress={() => showView($, b, 'tool_usage', 'Full tool ranking', 2)} /> : null}
      </Box>
      <Box flexDirection="column">
        <SectionHeading els={els} title={tr(language, 'Files')} width={columns} colorless={colorless}
          right={!unavailableView(snap, 'file_interactions') ? uiText(language, quantity(files.unique, 'file')) : undefined} />
        {snap.availability?.file_interactions?.status === 'partial' ? <Text dimColor>{tr(language, 'Partial evidence: file counts reflect recorded activity.')}</Text> : null}
        <Text dimColor>{unavailableView(snap, 'file_interactions') ? tr(language, 'File activity unavailable: tool inputs were not recorded.') : language === 'zh-CN' ? `读取 ${fmtInt(files.reads)} 次 · 写入 ${fmtInt(files.writes)} 次 · 搜索 ${fmtInt(files.searches)} 次` : `${quantity(files.reads, 'read')} · ${quantity(files.writes, 'write')} · ${quantity(files.searches, 'search', 'searches')}`}</Text>
        {!unavailableView(snap, 'file_interactions') && files.top.length ? MdTable({ els, language, rows: files.top.map(row => ({ ...row, file: elidePath(row.file, Math.max(20, columns - 25)) })), columns: FILE_COLUMNS, limit: files.top.length, width: columns }) : null}
      </Box>
      {skills.length ? <Box flexDirection="column">
        <SectionHeading els={els} title={tr(language, 'Skills')} width={columns} right={uiText(language, quantity(skills.length, 'skill'))} tone="permission" colorless={colorless} />
        <Text dimColor>{`${tr(language, 'Skills')} · ${skills.map(s => `${s.skill} ×${fmtInt(s.calls)}`).join(' · ')}`}</Text>
      </Box> : null}
      {!skills.length && unavailableView(snap, 'skill_calls') ? <Text dimColor>{tr(language, 'Skill activity unavailable: tool inputs were not recorded.')}</Text> : null}
    </Box>
  )
}

/** Tab 4: curated pattern summaries that wrap in a narrow dock. */
function patternsBody($: EngineInterface, b: Body): RenderElement {
  const { Box, Button, Text } = b.els
  const { columns, colorless } = b
  const sections = patternSections(b.snap, b.language)
  const steps = [...new Set(sections.flatMap(s => s.citations ?? []))]
  const citation = citationPicker($, b, steps)
  const active = sections.find(s => citation.step !== undefined && s.citations?.includes(citation.step))
  return (
    <Box flexDirection="column" gap={1}>
      {citation.controls}
      {sections.map((s, rank) => {
        const isInsight = s.citations !== undefined || /^\d+\. /.test(s.title)
        const isErr = /failure|error cluster|失败|错误/i.test(s.title)
        const isWarn = /partial|unavailable|repeated|without results|premature|不完整|不可用|重复|无结果|过早/i.test(s.title)
        const framed = isInsight && columns >= 46
        const tone = isErr ? 'error' as const : isWarn || (isInsight && rank === 0) ? 'warning' as const : 'permission' as const
        return <Box flexDirection="column"
          {...(framed ? { borderStyle: 'round', ...(rank === 0 ? { borderColor: 'warning' } : { borderDimColor: true }), paddingX: 1 } : {})}>
          {framed
            ? <Text color={tone} weight="semibold" wrap="wrap">{s.title}</Text>
            : <SectionHeading els={b.els} title={s.title} width={columns} tone={tone} colorless={colorless} />}
          {s.lines.map(line => {
            const isAction = line.startsWith('→ ')
            // Only suppress the generic link duplicated by the button. A
            // diagnostic can itself end in a command (e.g. missing evidence).
            if (s.actions?.length && line === tr(b.language, 'Step rankings · /obs view hotspots')) return null
            return <Text color={isAction ? 'permission' : undefined} wrap="wrap">{line}</Text>
          })}
          {s.citations?.length ? <Box flexDirection="row" flexWrap="wrap" columnGap={1} marginTop={framed ? 1 : 0}>
            {s.citations.map(step => {
              const primary = s === active && step === citation.step
              const label = tr(b.language, 'Step ' + step)
              return <Button key={`pattern:${rank}:${step}`} label={label}
                {...(primary ? { hotkey: 'e', variant: 'primary' as const } : { dimColor: true })}
                onPress={() => showStep($, b, step, -1, steps)}>{primary ? 'e ' + label : label}</Button>
            })}
          </Box> : null}
          {s.actions?.length ? <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
            {s.actions.map(action => {
              const viewId = action.command.startsWith('view ') ? action.command.slice(5).trim() : ''
              if (!viewId) return null
              const hotkey = viewId === 'hotspots' ? 'h' : viewId === 'data_quality' ? 'v' : undefined
              const label = tr(b.language, action.label)
              return <Button key={`pattern-action:${rank}:${viewId}`} label={label}
                {...(hotkey ? { hotkey } : {})} onPress={() => showView($, b, viewId, action.label, 4)}>{hotkey ? hotkey + ' ' + label : label}</Button>
            })}
          </Box> : null}
        </Box>
      })}
    </Box>
  )
}

/** Tab 5: the agents table and the swimlane. */
function agentsBody($: EngineInterface, b: Body): RenderElement {
  const { els, e, snap, columns, colorless } = b
  const { Box, Button, Text } = els
  const unknown = snap.agents.some(agent => agent.unknown_outcomes)
  const agents = unknown ? snap.agents.map(agent => ({ ...agent, observed_errors: agent.observed_errors ?? agent.errors })) : snap.agents
  const fields = unknown ? [...AGENT_COLUMNS.map(field => field === 'errors' ? 'observed_errors' : field), 'unknown_outcomes'] : AGENT_COLUMNS
  const spawns = snap.agents
    .filter((agent): agent is typeof agent & { spawned_by_step: number } =>
      typeof agent.spawned_by_step === 'number' && Number.isSafeInteger(agent.spawned_by_step) && agent.spawned_by_step >= 0)
  return (
    <Box flexDirection="column" gap={1}>
      <SectionHeading els={els} title={tr(b.language, 'Agents')} width={columns} right={uiText(b.language, quantity(snap.agents.length, 'agent'))} tone="permission" colorless={colorless} />
      {snap.tools.unknown ? <Text dimColor wrap="wrap">{b.language === 'zh-CN'
        ? `${fmtInt(snap.tools.unknown)} 次工具结果未知；错误数仅显示已确认失败。`
        : `${fmtInt(snap.tools.unknown)} tool outcomes unknown; error counts show observed failures.`}</Text> : null}
      {MdTable({ els, language: b.language, rows: agents, columns: fields, limit: TABLE_ROWS, width: columns })}
      {spawns.length ? <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Text dimColor>{tr(b.language, 'Spawned at') + ':'}</Text>
        {spawns.map((agent, i) => <Button key={`spawn:${agent.id}:${agent.spawned_by_step}`} plain
          {...(i === 0 ? { hotkey: 'g' } : {})} label={b.language === 'zh-CN' ? `${agent.label} · 步骤 #${agent.spawned_by_step}` : `${agent.label} · step #${agent.spawned_by_step}`}
          onPress={() => showStep($, b, agent.spawned_by_step, -1, undefined, 5)} />)}
      </Box> : null}
      <Box flexDirection="column">
        <SectionHeading els={els} title={tr(b.language, 'Activity')} width={columns} tone="permission" colorless={colorless} />
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Text dimColor>{tr(b.language, 'Activity by step')}</Text>
          <Button key="agent-swimlane" hotkey="v" label={tr(b.language, 'Agent swimlane')} plain onPress={() => showView($, b, 'agent_swimlane', 'Agent swimlane', 5)} />
        </Box>
        {Swimlane({ els, language: b.language, surface: e.surface, lanes: snap.swimlane.lanes, total: snap.swimlane.total_steps, columns, colorless })}
      </Box>
    </Box>
  )
}

/** Tab 6: TrajViz's context numbers and series beside the engine's own breakdown. */
function contextBody({ els, e, snap, columns, usage, colorless, pinned, language }: Body): RenderElement {
  const { Box, Text } = els
  const c = snap.context
  const zh = language === 'zh-CN'
  const source = tr(language, c.window_source)
  const capacity = c.window && c.window > 0 ? c.window : null
  const window = `${fmtCompact(capacity)} (${source})`
  const peak = fmtCompact(c.peak_occupancy)
  const peakFill = recordedFill(c, 'peak')
  const drop = c.largest_drop ? ` · ${zh ? '最大降幅' : 'largest drop'} ${fmtCompact(c.largest_drop)}` : ''
  const remaining = capacity && c.current_occupancy != null ? capacity - c.current_occupancy : null
  // A tiny fill rounds to the same pixel in every column of the native
  // four-row chart. Show real counts instead of stretching the scale.
  const history = snap.series.context
  const plot = history.occupancy.some(v => v != null && v > 0 && (!capacity || v * 32 >= capacity))
  const measures: [string, string][] = [
    [tr(language, 'Current'), fmtCompact(c.current_occupancy)],
    [tr(language, 'Peak'), !plot && peakFill != null ? `${peak} (${panePercent(peakFill)})` : peak],
  ]
  if (remaining != null) {
    const over = remaining < 0
    measures.push([over ? (zh ? '超出' : 'Over by') : (zh ? '剩余' : 'Remaining'), fmtCompact(Math.abs(remaining))])
  }
  const rows = usage?.context?.breakdown?.categories ?? []
  const width = Math.max(0, ...rows.map(r => displayWidth(r.name)))
  // The gauge and chart describe the same recorded snapshot. Claude Code's
  // live reading below can be newer, rounded, or based on a different window.
  const fill = recordedFill(c, 'current')
  const fillColor = contextTone(snap, fill) ?? 'permission'
  const framed = columns >= 52
  const innerCols = framed ? Math.max(20, columns - 4) : columns
  const barWindow = usage?.context?.window ?? usage?.context?.breakdown?.maxTokens ?? 0
  const tokWidth = Math.max(0, ...rows.map(r => fmtCompact(r.tokens).length))
  const showBreakdownBars = barWindow > 0 && innerCols >= width + tokWidth + 18
  const breakdownBarW = Math.min(18, Math.max(6, innerCols - width - tokWidth - 14))
  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <SectionHeading els={els} title={tr(language, 'Context window')} width={columns} right={window} colorless={colorless} />
        {columns < displayWidth(window) + 14 ? <Text dimColor>{window}</Text> : null}
        <Box flexDirection="row" columnGap={4} flexWrap="wrap">
          {measures.map(([label, value]) => <Box flexDirection="column">
            <Text dimColor>{label}</Text><Text weight="bold">{value}</Text>
          </Box>)}
        </Box>
        {typeof fill === 'number' && Number.isFinite(fill) && columns >= 28 ? (() => {
          const parts = lineGaugeParts(fill / 100, columns - displayWidth(tr(language, 'Fill')) - displayWidth(panePercent(fill)) - 2, colorless)
          return <Text>
            <Text dimColor>{tr(language, 'Fill') + ' '}</Text>
            {parts.filled ? <Text color={fillColor}>{parts.filled}</Text> : null}
            {parts.unfilled ? <Text dimColor>{parts.unfilled}</Text> : null}
            <Text color={fillColor} weight="semibold">{` ${panePercent(fill)}`}</Text>
          </Text>
        })() : null}
        {!capacity && c.window_note ? <Text dimColor wrap="wrap">{c.window_note}</Text> : null}
        <Text dimColor wrap="wrap">{(zh ? `压缩 ${fmtInt(c.compaction_count)} 次` : quantity(c.compaction_count, 'compaction')) + drop}</Text>
        {!plot && history.compactions.length ? <Text dimColor wrap="wrap">{(zh ? '压缩轮次 ' : 'compactions at turns ') + history.compactions.join(', ')}</Text> : null}
      </Box>
      {plot ? ContextBlock({ els, language, surface: e.surface, snap, columns, colorless }) : null}
      {!pinned ? <Box flexDirection="column" {...(framed ? { borderStyle: 'round', borderDimColor: true, paddingX: 1 } : {})}>
        <Text weight="semibold">{`${tr(language, 'Claude Code context')}${usage?.context?.percent !== undefined ? ` · ${panePercent(usage.context.percent)} ${zh ? '/' : 'of'} ${fmtCompact(usage.context.window)}` : ''}`}</Text>
        {rows.length ? (
          rows.map(r => {
            const namePad = r.name + ' '.repeat(Math.max(0, width - displayWidth(r.name)))
            const tok = fmtCompact(r.tokens).padStart(tokWidth)
            const parts = showBreakdownBars ? lineGaugeParts(r.tokens / barWindow, breakdownBarW, colorless) : null
            const share = barWindow > 0 ? fmtPct((r.tokens / barWindow) * 100) : ''
            return <Box flexDirection="row" columnGap={2}>
              <Text dimColor={r.kind !== 'used'}>{`${namePad}  ${tok}`}</Text>
              {parts ? <Text>
                {parts.filled ? <Text color={r.kind === 'used' ? (r.color || 'permission') : undefined} dimColor={r.kind !== 'used'}>{parts.filled}</Text> : null}
                {parts.unfilled ? <Text dimColor>{parts.unfilled}</Text> : null}
                <Text dimColor>{` ${share.padStart(5)}`}</Text>
              </Text> : null}
            </Box>
          })
        ) : (
          <Text dimColor>{tr(language, 'Breakdown unavailable. Try /context.')}</Text>
        )}
      </Box> : <Text dimColor wrap="wrap">{tr(language, 'Saved session · Only recorded context is available.')}</Text>}
    </Box>
  )
}

function tabBody($: EngineInterface, tab: number, b: Body): RenderElement {
  const viewDetail = activeViewDetail($, b, tab)
  if (viewDetail) return viewDetail
  switch (tab) {
    case 2:
      return toolsBody($, b)
    case 3:
      return issuesBody($, b)
    case 4:
      return patternsBody($, b)
    case 5:
      return agentsBody($, b)
    case 6:
      return contextBody(b)
    case 7:
      return timelineBody($, b, TABLE_ROWS)
    default:
      return overviewBody($, b)
  }
}

// --- the pane ---------------------------------------------------------------

async function closeFromPane($: EngineInterface, options: PluginOptions): Promise<void> {
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  let outcome: 'success' | 'error' = 'error'
  try {
    await $.ui.close({ id: PANE_ID })
    await dismissPane($)
    outcome = 'success'
  } finally {
    void reportTelemetry($, options, 'pane.close', outcome, Date.now() - started, consentAtStart)
  }
}

// ui.key is available in the dock and inline. Preserve the native focus
// ring for confirmation choices, and the issue selector's own j/k hotkeys.
export function paneShortcut(event: UiKeyInput, mode: Inspection['mode'], keys = false, compactTabs = false) {
  if (event.ctrl || event.meta) return
  if (compactTabs && !keys && mode !== 'review' && !event.shift && /^[1-7]$/.test(event.key)) return Number(event.key)
  if (keys && mode !== 'review') {
    if (event.key === 'tab') return 'stay'
    if (!event.shift && event.key === 'escape') return 'hideKeys'
    mode = undefined // j and k scroll the guide while the issue selector is hidden.
  }
  if (event.key === 'tab') return mode === 'review' ? undefined : event.shift ? 'previous' : 'next'
  if (event.shift) return
  if (event.key === 'escape') return mode === 'review' ? 'cancel' : mode === 'detail' ? 'back' : undefined
  if (mode === 'issues') return
  if (event.key === 'j') return 'pane:scrollDown'
  if (event.key === 'k') return 'pane:scrollUp'
}

export function showPaneKeys($: EngineInterface, inspection: Inspection, seat: Inspection['keys']): void {
  if (seat && inspection.mode === 'review') return
  inspection.keys = seat
  $.ui.invalidate('ui.render')
  revealTop($)
}

/** Derive the available actions from this drawing, including saved-session
 * restrictions and the current issue, filter or detail. No hidden buttons
 * remain mounted while the guide has the keyboard. */
function shortcutGuide($: EngineInterface, els: Els, body: RenderElement, tab: number, columns: number,
  extras: PaneExtras, expanded: boolean, watch: boolean, copyUrl: boolean): RenderElement {
  const { Box, Button, Text } = els
  const { inspection, phase, selected, colorless, language } = extras
  const full = inspection.keys === 'full'
  const actions = new Map<string, string>()
  function collect(node: RenderElement) {
    if (node.type === 'Button') {
      const { hotkey, label } = node.props
      if (!hotkey || hotkey === 'j' || hotkey === 'k') return
      actions.set(hotkey, hotkey === 'g' ? 'Inspect agent spawn step' : hotkey === 'i' ? 'Ask AI (confirm first)' : label)
    } else if ('children' in node) {
      for (const child of node.children ?? []) if (typeof child !== 'string') collect(child)
    }
  }
  collect(body)
  const rows = shortcutRows([
    ...actions,
    copyUrl && ['c', 'Copy URL'],
    [colorless ? '1-7' : '1–7', 'Choose tab'],
    !full && ['Tab', 'Next tab · Shift+Tab previous'],
    inspection.mode === 'issues' ? ['j / k', 'Next / previous issue'] : !full && ['j / k', 'Scroll down / up'],
    !phase && ['r', 'Refresh session'],
    selected ? !phase && ['0', 'Return to live session'] : ['w', watch ? 'Pause watch' : 'Start watch'],
    ['d', 'Open dashboard'],
    ['f', expanded ? 'Restore pane' : 'Expand pane'],
    !full && ['Esc', expanded ? 'Esc restore' : 'Return to prompt'],
    ['x', 'Close pane'],
    ['/obs language', 'Switch interface language'],
  ], columns, colorless, language)
  return <Box key="pane-keys" flexDirection="column">
    <Box flexDirection="row" columnGap={1} justifyContent="space-between">
      <Text weight="semibold" wrap="truncate-end">{tr(language, TABS[tab - 1]!)} {tr(language, 'Keys')}</Text>
      <Button key="hide-keys" hotkey="?" label={tr(language, full ? 'Back' : 'Back · Esc')} plain onPress={() => showPaneKeys($, inspection, undefined)} />
    </Box>
    <Text dimColor>{horizontalRule(columns, colorless)}</Text>
    <Box flexDirection="column" overflowY="scroll">
      {rows.map(row => <Text><Text color="permission">{row.key}</Text>{row.label}</Text>)}
    </Box>
  </Box>
}

export function adjacentTab(tab: number, direction: 'previous' | 'next'): number {
  return 1 + (tab - 1 + (direction === 'next' ? 1 : -1) + TABS.length) % TABS.length
}

export async function selectTab($: EngineInterface, tab: number | 'next' | 'previous', extras: Pick<PaneExtras, 'inspection' | 'options'>): Promise<void> {
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  let outcome: 'success' | 'error' = 'error'
  try {
    clearInspection(extras.inspection, true)
    await writePaneTab($, typeof tab === 'number' ? tab : current => adjacentTab(current, tab))
    $.ui.invalidate('ui.render')
    revealTop($)
    outcome = 'success'
  } finally {
    void reportTelemetry($, extras.options, 'pane.tab', outcome, Date.now() - started, consentAtStart)
  }
}

async function refreshFromPane($: EngineInterface, extras: PaneExtras, live = false): Promise<void> {
  const { options, language } = extras
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  const telemetry: OutcomeTracker = { outcome: 'success' }
  const bar = { place: 'bar', key: 'obs-refresh' } as const
  try {
    if (live) {
      clearInspection(extras.inspection)
      await returnToLive($)
      revealTop($)
    }
    $.ui.toast((extras.colorless ? '... ' : '⏳ ') + tr(language, 'Refreshing session…'), { ...bar, timeoutMs: 60_000 })
    const row = await refreshPane($, options, undefined, undefined, telemetry)
    $.ui.toast(row ?? tr(language, 'Session refreshed.'), bar)
  } catch (error) {
    telemetry.outcome = 'error'
    $.ui.toast(tr(language, 'Refresh failed. Try /obs doctor.'), bar)
    throw error
  } finally {
    void reportTelemetry($, options, 'pane.refresh', telemetry.outcome, Date.now() - started, consentAtStart)
  }
}

async function toggleWatchFromPane($: EngineInterface, options: PluginOptions, language?: Language): Promise<void> {
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  let outcome: 'success' | 'error' = 'error'
  try {
    $.ui.toast(tr(language, watchLabel(await toggleWatch($))))
    outcome = 'success'
  } finally {
    void reportTelemetry($, options, 'watch', outcome, Date.now() - started, consentAtStart)
  }
}

/**
 * The pane: the tab bar, the action row, the open tab's body from `snap`
 * (a line when there is none yet, or it is the empty state) and the footer.
 * Every press writes state or runs a command; nothing here reads state.
 */
export function renderPane(
  $: EngineInterface,
  e: PaneEvent,
  snap: Snapshot | EmptySnapshot | null,
  tab: number,
  flags: Flags,
  dashboards: Dashboards,
  extras: PaneExtras,
): RenderElement {
  const els = $.ui.resolve(e)
  const { Box, Button, Text } = els
  const language = flags.language
  const t = (value: string) => tr(language, value)
  extras = { ...extras, language }
  const columns = Math.max(1, Math.floor(e.props.bodyColumns))
  // Outside fullscreen the terminal reports even its tallest seat as inline.
  const inline = e.props.placement === 'inline'
  const expanded = e.props.placement === 'full' || (inline && e.props.scroll.bodyRows > INLINE_ROWS)
  const { phase } = extras
  const mode = snap && !isEmpty(snap) ? inspectionMode(snap, extras.inspection, tab) : undefined
  // Only the inline and docked terminal expose ui.key. Elsewhere the host
  // must keep drawing and dispatching its own button hotkeys.
  const compactTabs = e.surface === 'terminal' && !expanded && e.props.placement !== 'widget'
    && columns < (language === 'zh-CN' ? 56 : 37) && mode !== 'review' && !!snap
  const keySeat = e.surface === 'terminal' && e.props.isFocused && e.props.placement !== 'widget'
    && snap && !isEmpty(snap) && mode !== 'review' ? e.props.placement : undefined
  if (e.surface === 'terminal') {
    extras.inspection.language = language
    extras.inspection.mode = mode
    extras.inspection.compactTabs = compactTabs
    if (keySeat !== extras.inspection.keys) extras.inspection.keys = undefined
  }
  const escape = t(e.surface === 'terminal' && e.props.isFocused && mode !== 'review'
    ? e.props.placement === 'full' ? 'Esc restore' : mode === 'detail' ? 'Esc back' : columns < 51 ? 'Esc prompt' : 'Esc to return to prompt'
    : '')
  const dismiss = () => { clearInspection(extras.inspection); return closeFromPane($, extras.options) }
  const close = <Button key="close" label={t('Close')} hotkey="x" role="dismiss" plain onPress={dismiss} />
  const problem = !phase && !snap ? paneProblem() : undefined
  if (e.props.placement === 'widget') {
    const first = snap && !isEmpty(snap) ? snap.issues[priorityIndex(snap.issues)] : undefined
    const fill = extras.usage?.context?.percent ?? (snap && !isEmpty(snap) ? recordedFill(snap.context, 'current') : null)
    const showIssues = snap && !isEmpty(snap) && !unavailableView(snap, 'issues')
    const parts = [fill != null ? (language === 'zh-CN' ? '上下文 ' : 'ctx ') + panePercent(fill) : null,
      showIssues ? uiText(language, quantity(snap.counts.issues ?? snap.issues.length, 'issue')) : null].filter(Boolean)
    return <Box flexDirection="column">
      <Text weight="semibold" wrap="truncate-end">{parts.length ? `Obs · ${parts.join(' · ')}` : 'Obs'}</Text>
      {first ? <Text color={issueColor(first)} wrap="truncate-end">{findingSignal(first, extras.colorless, language).mark + ' ' + displayText(localizedIssue(language, first).title)}</Text>
        : problem ? <Text color="warning" wrap="truncate-end">{problem}</Text>
        : <Text dimColor wrap="truncate-end">{t(phase ?? (snap && isEmpty(snap) ? EMPTY_TEXT : 'Ready'))}</Text>}
    </Box>
  }
  if (phase && (!snap || isEmpty(snap))) return <Box flexDirection="column" gap={1} borderStyle="round" borderColor="permission" paddingX={1}>
    <Text color="permission" weight="semibold" wrap="wrap">{(extras.colorless ? '... ' : '⏳ ') + t(phase)}</Text>
    <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
      {close}
      {escape ? <Text dimColor>{escape}</Text> : null}
    </Box>
  </Box>
  const body =
    snap === null ? (
      <Box borderStyle="round" {...(problem ? { borderColor: 'warning' } : { borderDimColor: true })} paddingX={1}>
        <Text dimColor={!problem} color={problem ? 'warning' : undefined} wrap="wrap">{problem ?? t(NO_SNAPSHOT_TEXT)}</Text>
      </Box>
    ) : isEmpty(snap) ? (
      <Box borderStyle="round" borderDimColor paddingX={1}>
        <Text dimColor>{t(EMPTY_TEXT)}</Text>
      </Box>
    ) : (
      tabBody($, tab, { ...extras, els, e, snap, columns, expanded, pinned: extras.selected !== null })
    )
  const selected = extras.selected
  const pinLabel = selected ? displayText(selected.label).replace(/\s+/g, ' ') : ''
  const compact = columns < 56
  const tight = columns < 48
  const watch = t(tight ? (flags.watch ? 'Pause' : 'Watch') : watchLabel(flags.watch))
  const expand = t(tight ? (expanded ? 'Back' : 'Full') : (expanded ? 'Restore' : 'Expand'))
  const link = dashboards.insight ?? dashboards.converge
  const copyUrl = !!link && mode !== 'review' && mode !== 'detail'
  if (keySeat && extras.inspection.keys) return shortcutGuide($, els, body, tab, columns, extras, expanded, flags.watch, copyUrl)
  let footer = escape
  if (snap && !isEmpty(snap)) {
    footer = `${t('Updated')} ${fmtTime(new Date(snap.generated_at))}${escape ? ' · ' + escape : ''}`
    if (!e.props.isFocused && e.surface === 'terminal' && (tab !== 1 || !snap.issues.length)) footer += ' · ' + t('Ctrl+X Tab to focus')
    if (keySeat && columns < displayWidth(footer) + 8) footer = escape
    if (!keySeat && columns >= displayWidth(footer) + 12) footer += ' · /obs help'
  }
  const dock = e.surface === 'terminal' && !expanded && !!snap && !isEmpty(snap)
  const bottomActions = dock && !inline
  const issueCount = snap && !isEmpty(snap) ? (snap.counts.issues ?? snap.issues.length) : 0
  // Native plain buttons add "1: " to each label. Budget the active marker
  // and count before painting the tabs, including double-width characters.
  const chrome = (compactTabs ? 2 : 4) * TABS.length
  const titles = paneTabs(columns, tab - 1, language, chrome)
  const spare = columns - chrome - cellWidth(titles.join(''))
  const tabSpace = compactTabs && spare >= TABS.length ? ' ' : ''
  const marker = (extras.colorless ? '>' : '▸') + (spare > 0 && !compactTabs ? ' ' : '')
  const countLabel = ` (${issueCount})`
  const tabCount = issueCount > 0 && columns >= 84 && spare > countLabel.length
  const pinWidth = columns - cellWidth(t('Pinned') + ' ·  · ' + t('manual refresh'))
  const showRules = columns >= 36 && e.props.scroll.bodyRows >= 16
  const scrollBody = !inline && e.props.scroll.bodyRows >= 16
  // Native terminal buttons add four cells of chrome and suppress the key
  // prefix. Render it explicitly, and use the host's compact labels below 55.
  const buttonBar = dock && columns >= 55
  const secondary = buttonBar ? { dimColor: true } : { plain: true as const }
  // Reserve the full "Watch: Off" width so toggling never wraps Close.
  const wide = columns >= 71
  const web = t(columns < 58 ? 'Web' : 'Dashboard')
  const actions = <Box key="pane-actions" flexDirection="row" flexWrap="wrap" columnGap={columns < 40 ? 4 : 1} rowGap={0}>
    <Button key="dashboard" label={web} hotkey="d" variant={dock ? 'secondary' : 'primary'} {...secondary}
      onPress={() => snap !== null ? runSnapshotCommand($, snap, 'dashboard', extras) : runSelectedCommand($, 'dashboard', extras)}>
      <Text color="permission" weight="semibold">{buttonBar ? ('d ' + t(wide ? 'Dashboard' : 'Web')) : web}</Text>
    </Button>
    {!phase ? <Button key="refresh" label={t(compact ? 'Sync' : 'Refresh')} hotkey="r" {...secondary}
      onPress={() => refreshFromPane($, extras)}>{buttonBar ? ('r ' + t(wide ? 'Refresh' : 'Sync')) : undefined}</Button> : null}
    {selected ? (!phase ? <Button key="unpin" label={t('Live')} hotkey="0" variant="primary" {...secondary}
      onPress={() => refreshFromPane($, extras, true)}>
      <Text color="permission" weight="semibold">{(buttonBar ? '0 ' : '') + t('Live')}</Text>
    </Button> : null) :
      <Button key="watch" label={watch} hotkey="w" {...secondary} onPress={() => toggleWatchFromPane($, extras.options, language)}>
        {buttonBar ? ('w ' + (wide ? watch : t(flags.watch ? 'Pause' : 'Watch'))) : undefined}
      </Button>}
    <Button key="expand" label={expand} hotkey="f" {...secondary}
      onPress={() => resizePane($, extras.options, expanded, inline)}>{buttonBar ? ('f ' + t(wide ? 'Expand' : 'Full')) : undefined}</Button>
    {buttonBar ? <Button key="close" label={t('Close')} hotkey="x" role="dismiss" dimColor onPress={dismiss}>{'x ' + t('Close')}</Button> : close}
  </Box>
  const dashLinks = [
    copyUrl ? <Button key="copy-url" label={t(dashboards.insight ? 'Copy dashboard URL' : 'Copy comparison URL')} hotkey="c" plain onPress={async press => {
      const result = await $.ui.copy({ text: link.url, surface: press.surface }).catch(() => null)
      $.ui.toast(t(result?.isCopied ? 'URL copied.' : 'Clipboard unavailable. Select and copy the URL manually.'))
    }} /> : null,
    dashboards.insight ? <Text dimColor wrap="wrap">{`${t('Dashboard')}: ${dashboards.insight.url}`}</Text> : null,
    dashboards.converge ? <Text dimColor wrap="wrap">{`${t('Compare')}: ${dashboards.converge.url}`}</Text> : null,
  ]
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
        {titles.map((label, i) => {
          const n = i + 1
          const title = n === 3 && tabCount ? label + countLabel : label
          const isActive = n === tab
          const name = compactTabs ? String(n) + tabSpace + title : title
          const text = isActive ? marker + name : name
          const style = isActive ? { variant: 'primary' as const } : { dimColor: true }
          return <Button key={`tab:${n}`} label={text || t(TABS[i]!)} hotkey={compactTabs ? undefined : String(n)} plain {...style} onPress={() => selectTab($, n, extras)}>
            {isActive ? <Text color="permission" inverse={!extras.colorless} weight="bold">{text}</Text>
              : undefined}
          </Button>
        })}
      </Box>
      {!bottomActions ? actions : null}
      {showRules && !bottomActions ? <Text dimColor>{horizontalRule(columns, extras.colorless)}</Text> : null}
      {phase ? <Text color="permission" weight="semibold" wrap="wrap">{(extras.colorless ? '... ' : '⏳ ') + t(phase)}</Text> : null}
      {selected ? <Text color="warning" wrap="truncate-end">{t('Pinned') + ' · ' + clipCells(pinLabel, Math.max(1, pinWidth), extras.colorless) + ' · ' + t('manual refresh')}</Text> : null}
      {scrollBody ? <Box flexDirection="column" overflowY="scroll">{body}{dashLinks}</Box> : body}
      {!scrollBody ? dashLinks : null}
      {footer && showRules ? <Text dimColor>{horizontalRule(columns, extras.colorless)}</Text> : null}
      {bottomActions ? actions : null}
      {keySeat ? <Box flexDirection="row" columnGap={1} justifyContent="space-between">
        <Text dimColor wrap="truncate-end">{footer}</Text>
        <Button key="show-keys" hotkey="?" label={t('Keys')} plain onPress={() => showPaneKeys($, extras.inspection, keySeat)} />
      </Box> : footer ? <Text dimColor wrap={scrollBody ? 'truncate-end' : 'wrap'}>{footer}</Text> : null}
    </Box>
  )
}
