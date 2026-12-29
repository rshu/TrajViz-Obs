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
import { clip, displayText, failureSummary, fmtCompact, fmtInt, fmtPct, fmtTime, qualitySummary, quantity, unavailableView, watchLabel } from '../lib/format'
import { isEmpty } from '../lib/snapshot'
import { toggleWatch, writePaneTab } from '../lib/state'
import { reportTelemetry, telemetryConsentAtStart, type OutcomeTracker } from '../lib/telemetry'
import {
  activeViewDetail,
  askIssue,
  clearInspection,
  inspectionMode,
  issueLink,
  issuesBody,
  previewShortcut,
  revealTop,
  showStep,
  showView,
  timelineBody,
  type Inspection,
} from './inspection'
import { patternSections } from '../../shared/patterns'
import { displayWidth } from '../../shared/terminal-tables'
import { clipCells, horizontalRule, lineGaugeParts } from '../../shared/tui-widgets'
import {
  cacheEfficiency,
  ContextBlock,
  Comparison,
  HealthChips,
  issueColor,
  MdTable,
  PaneMetrics,
  PaneTrends,
  PhaseRibbon,
  recordedFill,
  statusColor,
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
export const TABS: readonly string[] = ['Overview', 'Tools', 'Issues', 'Patterns', 'Agents', 'Context', 'Timeline']
const SHORT_TABS = ['Over', 'Tools', 'Issues', 'Pat', 'Agt', 'Ctx', 'Log'] as const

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
export function renderPaneFailure($: EngineInterface, e: PaneEvent, error: HookFailure, options: PluginOptions): RenderElement {
  const { Box, Button, Text } = $.ui.resolve(e)
  $.ui.log(`obs pane: ${error.kind}${error.message ? `: ${error.message.slice(0, 2000)}` : ''}`, { to: 'debug' })
  return (
    <Box flexDirection="column" gap={1} borderStyle="round" borderColor="warning" paddingX={1}>
      <Text color="warning" weight="semibold">Unable to draw the obs pane.</Text>
      <Text dimColor>Retry the drawing, or run /obs dashboard for the full view.</Text>
      <Box flexDirection="row" columnGap={2}>
        <Button key="retry" label="Retry" hotkey="r" variant="primary" plain onPress={() => $.ui.invalidate('ui.render')}>
          <Text color="permission" weight="semibold">Retry</Text>
        </Button>
        <Button key="close" label="Close" hotkey="x" role="dismiss" plain onPress={() => closeFromPane($, options)} />
      </Box>
    </Box>
  )
}

function SectionHeading({ els, title, width, right, tone, colorless }: {
  els: Els; title: string; width: number; right?: string; tone?: 'permission' | 'warning' | 'error' | 'success'; colorless?: boolean
}): RenderElement {
  const { Box, Text } = els
  const rightText = right ? ` ${right}` : ''
  const rest = width - displayWidth(title) - displayWidth(rightText) - 5
  if (width < 28 || rest < 2) return <Text weight="semibold" color={tone} wrap="wrap">{title}</Text>
  const lead = colorless ? '--' : '──'
  return <Box flexDirection="row" columnGap={1}>
    <Text dimColor>{lead}</Text>
    <Text weight="semibold" color={tone}>{title}</Text>
    <Text dimColor>{horizontalRule(rest, colorless)}</Text>
    {right ? <Text dimColor>{right}</Text> : null}
  </Box>
}

// --- tab bodies -------------------------------------------------------------

type Body = PaneExtras & { els: Els; e: PaneEvent; snap: Snapshot; columns: number; pinned: boolean }

/** Short inline seats lead with the next action. Docks can also fit the
 * session identity, four paired metric rows, and the recent trends. */
function overviewBody($: EngineInterface, b: Body): RenderElement {
  const { els, e, snap, columns, usage, colorless, pinned } = b
  const { Box, Button, Text } = els
  const short = e.props.scroll.bodyRows < 21
  const tiny = e.props.scroll.bodyRows < 12
  const shown = tiny ? 1 : short ? 2 : OVERVIEW_ISSUES
  const issues = snap.counts.issues ?? snap.issues.length
  const first = snap.issues[0]
  const next = first?.suggestion || first?.why
  const focusFirst = e.surface === 'terminal' && !e.props.isFocused
  const quality = qualitySummary(snap)
  const title = displayText(snap.title ?? '').replace(/\s+/g, ' ').trim()
  const identity = !short && !pinned
  // Both the full grid and the compact token line include cache
  // efficiency, even when it is unknown.
  const health = snap.health.filter(row => {
    if (/^cache[ _]efficiency$/i.test(row.metric)) return false
    if (row.status === 'unavailable' || /^(?:n\/a|unknown|\?)?$/i.test(row.label.trim())) return true
    if (/^tool[ _]success$/i.test(row.metric)) return short || columns < 56
    if (/^errors$/i.test(row.metric) && row.label === String(snap.tools.failed)) return columns < 56
    return !/^context$/i.test(row.metric)
  })
  const framedIssue = !short && columns >= 46
  const issueTextCols = Math.max(24, (columns - (framedIssue ? 6 : 2)) * (short ? 2 : 3) - 6)
  const findings = first ? <Box key="top-issues" flexDirection="column"
    {...(framedIssue ? { borderStyle: 'round', borderColor: issueColor(first), paddingX: 1 } : {})}>
    <Box flexDirection="row" flexWrap="wrap" columnGap={2} rowGap={0}>
      <Text weight="semibold">{`${quantity(issues, 'issue')} · ${focusFirst ? 'Ctrl+X Tab, then' : 'press'} 3 for evidence`}</Text>
      {!focusFirst && first.steps[0] !== undefined ? <Button key="overview-step" hotkey="e" label={`Step ${first.steps[0]}`} plain onPress={() => showStep($, b, first.steps[0]!, 0)} /> : null}
      {!focusFirst ? <Button key="overview-ai" hotkey="i" label="Ask AI" plain onPress={() => askIssue($, b, 0)} /> : null}
      {!focusFirst ? previewShortcut($, b, shown) : null}
    </Box>
    {issueLink($, b, 0)}
    {next ? <Box paddingLeft={2}><Text wrap={tiny ? 'truncate-end' : 'wrap'}><Text color="permission" weight="semibold">Try: </Text>{clip(displayText(next).replace(/\s+/g, ' '), issueTextCols)}</Text></Box> : null}
    {snap.issues.length > 1 && shown > 1 ? <Box flexDirection="column">
      {framedIssue && columns >= 48 ? <Text dimColor>{horizontalRule(Math.max(8, columns - 4), colorless)}</Text> : null}
      {snap.issues.slice(1, shown).map((_, i) => issueLink($, b, i + 1))}
    </Box> : null}
  </Box> : unavailableView(snap, 'issues')
    ? <Text color="warning" wrap="wrap">Issues unavailable: required evidence was not recorded.</Text>
    : <Text><Text color="success">✓ </Text><Text dimColor>No observed issues.</Text></Text>
  const fill = usage?.context?.percent ?? recordedFill(snap.context, 'current')
  const cacheRow = snap.health.find(row => /cache[ _]efficiency/i.test(row.metric))
  const cacheUnavailable = cacheRow?.status === 'unavailable'
  const cacheMatch = !cacheUnavailable && cacheRow?.label ? /^([\d.]+)%$/.exec(cacheRow.label.trim()) : null
  const cachePct = cacheUnavailable ? null : cacheMatch ? Number(cacheMatch[1]) : (!cacheRow ? cacheEfficiency(snap.tokens) : null)
  const gauges: { key: string; label: string; ratio: number; pct: string; color?: 'success' | 'warning' | 'error' | 'permission' }[] = []
  if (typeof fill === 'number' && Number.isFinite(fill)) {
    gauges.push({ key: 'ctx', label: 'Ctx', ratio: fill / 100, pct: fmtPct(fill), color: fill > 85 ? 'error' : fill > 70 ? 'warning' : 'permission' })
  }
  if (cachePct !== null && Number.isFinite(cachePct)) {
    const c = cacheRow ? statusColor(cacheRow.status) : (cachePct >= 70 ? 'success' : cachePct >= 40 ? 'warning' : 'error')
    gauges.push({ key: 'cache', label: 'Cache', ratio: cachePct / 100, pct: cacheMatch ? cacheRow!.label.trim() : fmtPct(cachePct), color: c === 'success' || c === 'warning' || c === 'error' ? c : undefined })
  }
  const showGauges = !short && columns >= 52 && gauges.length > 0
  const gaugeWidth = columns >= 74 ? 12 : 9
  const framedTrends = !short && columns >= 52
  const trendCols = framedTrends ? Math.max(20, columns - 4) : columns
  return (
    <Box flexDirection="column" gap={short ? 0 : 1}>
      {Comparison({ els, snap, compact: short })}
      {short ? findings : null}
      <Box flexDirection="column">
        {identity ? <Text weight="semibold" wrap="truncate-end">{title ? `Live · ${title}` : 'Live session'}</Text> : null}
        {quality ? <Box flexDirection="row" columnGap={1} flexWrap="wrap">
          <Text color="warning" wrap="wrap">{quality}</Text>
          <Button key="data-quality" hotkey="q" label="Data quality" plain onPress={() => showView($, b, 'data_quality', 'Data quality', 1)} />
        </Box> : null}
        {PaneMetrics({ els, snap, usage: usage ?? undefined, columns, compact: short })}
        {!tiny && health.length ? HealthChips({ els, health, compact: short }) : null}
        {showGauges ? <Box key="pane-gauges" flexDirection="row" flexWrap="wrap" columnGap={3} rowGap={0}>
          {gauges.map(g => {
            const parts = lineGaugeParts(g.ratio, gaugeWidth, colorless)
            return <Text key={`gauge:${g.key}`}>
              <Text dimColor>{`${g.label} `}</Text>
              {parts.filled ? <Text color={g.color}>{parts.filled}</Text> : null}
              {parts.unfilled ? <Text dimColor>{parts.unfilled}</Text> : null}
              <Text color={g.color} weight="semibold">{` ${g.pct}`}</Text>
            </Text>
          })}
        </Box> : null}
      </Box>
      {!short ? findings : null}
      {!short ? <Box flexDirection="column"
        {...(framedTrends ? { borderStyle: 'round', borderDimColor: true, paddingX: 1 } : {})}>
        {PaneTrends({ els, snap, columns: trendCols })}
        {snap.phases.length && trendCols >= NARROW_COLUMNS ? <Box marginTop={1}>{PhaseRibbon({ els, phases: snap.phases, total: snap.swimlane.total_steps, columns: trendCols, colorless, compact: true })}</Box> : null}
      </Box> : null}
      {WarningsLine({ els, warnings: snap.trajviz.warnings })}
      {!short && columns < NARROW_COLUMNS ? <Text dimColor>{DRAG_TEXT}</Text> : null}
    </Box>
  )
}

/** Tab 2: the totals, one bar per tool, the files touched and the skills used. */
function toolsBody({ els, snap, columns, colorless }: Body): RenderElement {
  const { Box, Text } = els
  const { tools, files, skills } = snap
  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <SectionHeading els={els} title="Tools" width={columns} right={quantity(tools.calls, 'call')} tone="permission" colorless={colorless} />
        <Text>{`${quantity(tools.calls, 'call')} · Tool success ${fmtPct(tools.success_rate)} · ${failureSummary(tools.failed, tools.unknown)}`}</Text>
      </Box>
      {ToolBars({ els, byTool: tools.by_tool, width: columns, colorless })}
      <Box flexDirection="column">
        <SectionHeading els={els} title="Files" width={columns} right={!unavailableView(snap, 'file_interactions') ? quantity(files.unique, 'file') : undefined} tone="permission" colorless={colorless} />
        {snap.availability?.file_interactions?.status === 'partial' ? <Text dimColor>Partial evidence: file counts reflect recorded activity.</Text> : null}
        <Text dimColor>{unavailableView(snap, 'file_interactions') ? 'File activity unavailable: tool inputs were not recorded.' : `${quantity(files.unique, 'file')} touched · ${quantity(files.reads, 'read')} · ${quantity(files.writes, 'write')} · ${quantity(files.searches, 'search', 'searches')}`}</Text>
        {!unavailableView(snap, 'file_interactions') && files.top.length ? MdTable({ els, rows: files.top, columns: FILE_COLUMNS, limit: files.top.length, width: columns }) : null}
      </Box>
      {skills.length ? <Box flexDirection="column">
        <SectionHeading els={els} title="Skills" width={columns} right={quantity(skills.length, 'skill')} tone="permission" colorless={colorless} />
        <Text dimColor>{`Skills · ${skills.map(s => `${s.skill} ×${fmtInt(s.calls)}`).join(' · ')}`}</Text>
      </Box> : null}
      {!skills.length && unavailableView(snap, 'skill_calls') ? <Text dimColor>Skill activity unavailable: tool inputs were not recorded.</Text> : null}
    </Box>
  )
}

/** Tab 4: curated pattern summaries that wrap in a narrow dock. */
function patternsBody($: EngineInterface, b: Body): RenderElement {
  const { Box, Button, Text } = b.els
  const { columns, colorless } = b
  const sections = patternSections(b.snap)
  const first = sections.find(s => s.citations?.length)
  return (
    <Box flexDirection="column" gap={1}>
      {sections.map((s, rank) => {
        const isInsight = s.citations !== undefined || /^\d+\. /.test(s.title)
        const isErr = /failure|error cluster/i.test(s.title)
        const isWarn = /partial|unavailable|repeated|without results|premature/i.test(s.title)
        const framed = isInsight && columns >= 46
        const tone = isErr ? 'error' as const : isWarn || (isInsight && rank === 0) ? 'warning' as const : 'permission' as const
        return <Box flexDirection="column"
          {...(framed ? { borderStyle: 'round', ...(rank === 0 ? { borderColor: 'warning' } : { borderDimColor: true }), paddingX: 1 } : {})}>
          {framed
            ? <Text color={tone} weight="semibold" wrap="wrap">{s.title}</Text>
            : <SectionHeading els={b.els} title={s.title} width={columns} tone={tone} colorless={colorless} />}
          {s.lines.map(line => {
            const isAction = line.startsWith('→ ')
            const isHint = !!(s.actions?.length && line.includes('/obs view '))
            return <Text color={isAction ? 'permission' : undefined} dimColor={isHint} wrap="wrap">{line}</Text>
          })}
          {s.citations?.length ? <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
            <Text dimColor>Steps:</Text>
            {s.citations.map((step, i) => <Button key={`pattern:${rank}:${step}`} label={`Step ${step}`} plain
              {...(s === first && i === 0 ? { hotkey: 'e' } : {})} onPress={() => showStep($, b, step, -1, s.citations)} />)}
          </Box> : null}
          {s.actions?.length ? <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
            {s.actions.map(action => {
              const viewId = action.command.startsWith('view ') ? action.command.slice(5).trim() : ''
              if (!viewId) return null
              const hotkey = viewId === 'hotspots' ? 'h' : viewId === 'data_quality' ? 'q' : undefined
              return <Button key={`pattern-action:${rank}:${viewId}`} label={action.label} plain
                {...(hotkey ? { hotkey } : {})} onPress={() => showView($, b, viewId, action.label, 4)} />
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
      <SectionHeading els={els} title="Agents" width={columns} right={quantity(snap.agents.length, 'agent')} tone="permission" colorless={colorless} />
      {snap.tools.unknown ? <Text dimColor wrap="wrap">{`${fmtInt(snap.tools.unknown)} tool outcomes unknown; error counts show observed failures.`}</Text> : null}
      {MdTable({ els, rows: agents, columns: fields, limit: TABLE_ROWS, width: columns })}
      {spawns.length ? <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Text dimColor>Spawned at:</Text>
        {spawns.map((agent, i) => <Button key={`spawn:${agent.id}:${agent.spawned_by_step}`} plain
          {...(i === 0 ? { hotkey: 'g' } : {})} label={`${agent.label} · step #${agent.spawned_by_step}`}
          onPress={() => showStep($, b, agent.spawned_by_step, -1, undefined, 5)} />)}
      </Box> : null}
      <Box flexDirection="column">
        <SectionHeading els={els} title="Activity" width={columns} tone="permission" colorless={colorless} />
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Text dimColor>Activity by step</Text>
          <Button key="agent-swimlane" hotkey="v" label="Agent swimlane" plain onPress={() => showView($, b, 'agent_swimlane', 'Agent swimlane', 5)} />
        </Box>
        {Swimlane({ els, surface: e.surface, lanes: snap.swimlane.lanes, total: snap.swimlane.total_steps, columns, colorless })}
      </Box>
    </Box>
  )
}

/** Tab 6: TrajViz's context numbers and series beside the engine's own breakdown. */
function contextBody({ els, e, snap, columns, usage, colorless, pinned }: Body): RenderElement {
  const { Box, Text } = els
  const c = snap.context
  const window = c.window === null ? `window — (${c.window_note ?? c.window_source})` : `window ${fmtCompact(c.window)} (${c.window_source})`
  const now = c.current_occupancy === null ? 'now —' : `now ${fmtPct(recordedFill(c, 'current'))} (${fmtCompact(c.current_occupancy)})`
  const peak = c.peak_occupancy === null ? 'peak —' : `peak ${fmtPct(recordedFill(c, 'peak'))} (${fmtCompact(c.peak_occupancy)})`
  const drop = c.largest_drop === null ? '' : ` · largest drop ${fmtCompact(c.largest_drop)}`
  const rows = usage?.context?.breakdown?.categories ?? []
  const width = Math.max(0, ...rows.map(r => displayWidth(r.name)))
  const fill = usage?.context?.percent ?? recordedFill(c, 'current') ?? recordedFill(c, 'peak')
  const fillColor = fill != null && fill > 85 ? 'error' : fill != null && fill > 70 ? 'warning' : 'permission'
  const framed = columns >= 52
  const innerCols = framed ? Math.max(20, columns - 4) : columns
  const barWindow = usage?.context?.window ?? c.window ?? 0
  const tokWidth = Math.max(0, ...rows.map(r => fmtCompact(r.tokens).length))
  const showBreakdownBars = barWindow > 0 && innerCols >= width + tokWidth + 18
  const breakdownBarW = Math.min(18, Math.max(6, innerCols - width - tokWidth - 14))
  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text>{`${window} · ${now} · ${peak} · ${quantity(c.compaction_count, 'compaction')}${drop}`}</Text>
        {typeof fill === 'number' && Number.isFinite(fill) && columns >= 28 ? (() => {
          const parts = lineGaugeParts(fill / 100, Math.min(36, Math.max(8, columns - 14)), colorless)
          return <Text>
            <Text dimColor>Fill </Text>
            {parts.filled ? <Text color={fillColor}>{parts.filled}</Text> : null}
            {parts.unfilled ? <Text dimColor>{parts.unfilled}</Text> : null}
            <Text color={fillColor} weight="semibold">{` ${fmtPct(fill)}`}</Text>
          </Text>
        })() : null}
      </Box>
      <Box flexDirection="column" {...(framed ? { borderStyle: 'round', borderDimColor: true, paddingX: 1 } : {})}>
        {ContextBlock({ els, surface: e.surface, snap, columns: innerCols, colorless })}
      </Box>
      {!pinned ? <Box flexDirection="column" {...(framed ? { borderStyle: 'round', borderDimColor: true, paddingX: 1 } : {})}>
        <Text weight="semibold">{`Claude Code context${usage?.context?.percent !== undefined ? ` · ${fmtPct(usage.context.percent)} of ${fmtCompact(usage.context.window)}` : ''}`}</Text>
        {rows.length ? (
          rows.map(r => {
            const namePad = r.name + ' '.repeat(Math.max(0, width - displayWidth(r.name)))
            const tok = fmtCompact(r.tokens).padStart(tokWidth)
            const parts = showBreakdownBars ? lineGaugeParts(r.tokens / barWindow, breakdownBarW, colorless) : null
            const share = barWindow > 0 ? Math.round((r.tokens / barWindow) * 100) : 0
            return <Box flexDirection="row" columnGap={2}>
              <Text dimColor={r.kind !== 'used'}>{`${namePad}  ${tok}`}</Text>
              {parts ? <Text>
                {parts.filled ? <Text color={r.kind === 'used' ? (r.color || 'permission') : undefined} dimColor={r.kind !== 'used'}>{parts.filled}</Text> : null}
                {parts.unfilled ? <Text dimColor>{parts.unfilled}</Text> : null}
                <Text dimColor>{` ${String(share).padStart(2)}%`}</Text>
              </Text> : null}
            </Box>
          })
        ) : (
          <Text dimColor>Breakdown unavailable. Try /context.</Text>
        )}
      </Box> : <Text dimColor wrap="wrap">Saved session · Only recorded context is available.</Text>}
    </Box>
  )
}

function tabBody($: EngineInterface, tab: number, b: Body): RenderElement {
  const viewDetail = activeViewDetail($, b, tab)
  if (viewDetail) return viewDetail
  switch (tab) {
    case 2:
      return toolsBody(b)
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
export function paneShortcut(event: UiKeyInput, mode: Inspection['mode']) {
  if (event.ctrl || event.meta) return
  if (event.key === 'tab') return mode === 'review' ? undefined : event.shift ? 'previous' : 'next'
  if (event.shift) return
  if (event.key === 'escape') return mode === 'review' ? 'cancel' : mode === 'detail' ? 'back' : undefined
  if (mode === 'issues') return
  if (event.key === 'j') return 'pane:scrollDown'
  if (event.key === 'k') return 'pane:scrollUp'
}

export function adjacentTab(tab: number, direction: 'previous' | 'next'): number {
  return 1 + (tab - 1 + (direction === 'next' ? 1 : -1) + TABS.length) % TABS.length
}

export async function selectTab($: EngineInterface, tab: number | 'next' | 'previous', extras: Pick<PaneExtras, 'inspection' | 'options'>): Promise<void> {
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  let outcome: 'success' | 'error' = 'error'
  try {
    clearInspection(extras.inspection)
    await writePaneTab($, typeof tab === 'number' ? tab : current => adjacentTab(current, tab))
    $.ui.invalidate('ui.render')
    revealTop($)
    outcome = 'success'
  } finally {
    void reportTelemetry($, extras.options, 'pane.tab', outcome, Date.now() - started, consentAtStart)
  }
}

async function refreshFromPane($: EngineInterface, options: PluginOptions, live = false): Promise<void> {
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  const telemetry: OutcomeTracker = { outcome: 'success' }
  const bar = { place: 'bar', key: 'obs-refresh' } as const
  try {
    if (live) await returnToLive($)
    $.ui.toast('⏳ Refreshing session…', { ...bar, timeoutMs: 60_000 })
    const row = await refreshPane($, options, undefined, undefined, telemetry)
    $.ui.toast(row ?? 'Session refreshed.', bar)
  } catch (error) {
    telemetry.outcome = 'error'
    $.ui.toast('Refresh failed. Try /obs doctor.', bar)
    throw error
  } finally {
    void reportTelemetry($, options, 'pane.refresh', telemetry.outcome, Date.now() - started, consentAtStart)
  }
}

async function toggleWatchFromPane($: EngineInterface, options: PluginOptions): Promise<void> {
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  let outcome: 'success' | 'error' = 'error'
  try {
    $.ui.toast(watchLabel(await toggleWatch($)))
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
  const columns = Math.max(1, Math.floor(e.props.bodyColumns))
  // Outside fullscreen the terminal reports even its tallest seat as inline.
  const inline = e.props.placement === 'inline'
  const expanded = e.props.placement === 'full' || (inline && e.props.scroll.bodyRows > INLINE_ROWS)
  const { phase } = extras
  const mode = snap && !isEmpty(snap) ? inspectionMode(snap, extras.inspection, tab) : undefined
  if (e.surface === 'terminal') extras.inspection.mode = mode
  const escape = e.surface === 'terminal' && e.props.isFocused && mode !== 'review'
    ? mode === 'detail' ? 'Esc back' : 'Esc to return to prompt'
    : ''
  const close = <Button key="close" label="Close" hotkey="x" role="dismiss" plain onPress={() => { clearInspection(extras.inspection); return closeFromPane($, extras.options) }} />
  const problem = !phase && !snap ? paneProblem() : undefined
  if (e.props.placement === 'widget') {
    const first = snap && !isEmpty(snap) ? snap.issues[0] : undefined
    const fill = extras.usage?.context?.percent ?? (snap && !isEmpty(snap) ? recordedFill(snap.context, 'current') : null)
    const showIssues = snap && !isEmpty(snap) && !unavailableView(snap, 'issues')
    const parts = [fill != null ? `ctx ${fmtPct(fill)}` : null, showIssues ? quantity(snap.counts.issues ?? snap.issues.length, 'issue') : null].filter(Boolean)
    return <Box flexDirection="column">
      <Text weight="semibold" wrap="truncate-end">{parts.length ? `Obs · ${parts.join(' · ')}` : 'Obs'}</Text>
      {first ? <Text color={issueColor(first)} wrap="truncate-end">{displayText(first.title)}</Text>
        : problem ? <Text color="warning" wrap="truncate-end">{problem}</Text>
        : <Text dimColor wrap="truncate-end">{phase ?? (snap && isEmpty(snap) ? EMPTY_TEXT : 'Ready')}</Text>}
    </Box>
  }
  if (phase && (!snap || isEmpty(snap))) return <Box flexDirection="column" gap={1} borderStyle="round" borderColor="permission" paddingX={1}>
    <Text color="permission" weight="semibold" wrap="wrap">⏳ {phase}</Text>
    <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
      {close}
      {escape ? <Text dimColor>{escape}</Text> : null}
    </Box>
  </Box>
  const body =
    snap === null ? (
      <Box borderStyle="round" {...(problem ? { borderColor: 'warning' } : { borderDimColor: true })} paddingX={1}>
        <Text dimColor={!problem} color={problem ? 'warning' : undefined} wrap="wrap">{problem ?? NO_SNAPSHOT_TEXT}</Text>
      </Box>
    ) : isEmpty(snap) ? (
      <Box borderStyle="round" borderDimColor paddingX={1}>
        <Text dimColor>{EMPTY_TEXT}</Text>
      </Box>
    ) : (
      tabBody($, tab, { ...extras, els, e, snap, columns, pinned: extras.selected !== null })
    )
  const selected = extras.selected
  const pinLabel = selected ? displayText(selected.label).replace(/\s+/g, ' ') : ''
  const compact = columns < 56
  const link = dashboards.insight ?? dashboards.converge
  let footer = escape
  if (snap && !isEmpty(snap)) {
    footer = `Updated ${fmtTime(new Date(snap.generated_at))}${escape ? ' · ' + escape : ''}`
    if (!e.props.isFocused && e.surface === 'terminal' && (tab !== 1 || !snap.issues.length)) footer += ' · Ctrl+X Tab to focus'
    if (columns >= footer.length + 12) footer += ' · /obs help'
  }
  const issueCount = snap && !isEmpty(snap) ? (snap.counts.issues ?? snap.issues.length) : 0
  const showRules = columns >= 36 && e.props.scroll.bodyRows >= 16
  const scrollBody = !inline && e.props.scroll.bodyRows >= 16
  const dashLinks = [
    link && mode !== 'review' && mode !== 'detail' ? <Button key="copy-url" label={dashboards.insight ? 'Copy dashboard URL' : 'Copy comparison URL'} hotkey="c" plain onPress={async press => {
      const result = await $.ui.copy({ text: link.url, surface: press.surface }).catch(() => null)
      $.ui.toast(result?.isCopied ? 'URL copied.' : 'Clipboard unavailable. Select and copy the URL manually.')
    }} /> : null,
    dashboards.insight ? <Text dimColor wrap="wrap">{`Dashboard: ${dashboards.insight.url}`}</Text> : null,
    dashboards.converge ? <Text dimColor wrap="wrap">{`Compare: ${dashboards.converge.url}`}</Text> : null,
  ]
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
        {TABS.map((label, i) => {
          const n = i + 1
          const initials = ['O', 'T', 'I', 'P', 'A', 'C', 'L']
          const baseTitle = columns >= 80 ? label : !compact ? SHORT_TABS[i]! : n === tab ? label : initials[i]!
          const title = n === 3 && issueCount > 0 && columns >= 84 ? `${baseTitle} (${issueCount})` : baseTitle
          const isActive = n === tab
          const isAlert = n === 3 && issueCount > 0 && !isActive
          const text = isActive ? `▸ ${title}` : title
          const style = isActive ? { variant: 'primary' as const } : { dimColor: true }
          return <Button key={`tab:${n}`} label={text} hotkey={String(n)} plain {...style} onPress={() => selectTab($, n, extras)}>
            {isActive ? <Text color="permission" weight="semibold">{text}</Text>
              : isAlert ? <Text color="warning">{text}</Text>
              : undefined}
          </Button>
        })}
      </Box>
      <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
        <Button key="dashboard" label={columns < 58 ? 'Web' : 'Dashboard'} hotkey="d" variant="primary" plain onPress={() => snap !== null ? runSnapshotCommand($, snap, 'dashboard', extras) : runSelectedCommand($, 'dashboard', extras)}>
          <Text color="permission" weight="semibold">{columns < 58 ? 'Web' : 'Dashboard'}</Text>
        </Button>
        {!phase ? <Button key="refresh" label={compact ? 'Sync' : 'Refresh'} hotkey="r" plain onPress={() => refreshFromPane($, extras.options)} /> : null}
        {selected ? (!phase ? <Button key="unpin" label="Live" hotkey="0" variant="primary" plain onPress={() => refreshFromPane($, extras.options, true)}>
          <Text color="permission" weight="semibold">Live</Text>
        </Button> : null) :
          <Button key="watch" label={watchLabel(flags.watch)} hotkey="w" plain onPress={() => toggleWatchFromPane($, extras.options)} />}
        <Button key="expand" label={expanded ? 'Restore' : 'Expand'} hotkey="f" plain onPress={() => resizePane($, extras.options, expanded, inline)} />
        {close}
      </Box>
      {showRules ? <Text dimColor>{horizontalRule(columns, extras.colorless)}</Text> : null}
      {phase ? <Text color="permission" weight="semibold" wrap="wrap">⏳ {phase}</Text> : null}
      {selected ? <Text color="warning" wrap="truncate-end">{`Pinned · ${clipCells(pinLabel, Math.max(8, columns - 26), extras.colorless)} · manual refresh`}</Text> : null}
      {scrollBody ? <Box flexDirection="column" overflowY="scroll">{body}{dashLinks}</Box> : body}
      {!scrollBody ? dashLinks : null}
      {footer && showRules ? <Text dimColor>{horizontalRule(columns, extras.colorless)}</Text> : null}
      {footer ? <Text dimColor wrap={scrollBody ? 'truncate-end' : 'wrap'}>{footer}</Text> : null}
    </Box>
  )
}
