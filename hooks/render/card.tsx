// The overview card: `/obs`'s CommandOutput row drawn from its own snapshot.
// `renderCard` is a function declaration taking `$` (validate follows `$`
// across an import only into one); it reads nothing from state, the hook in
// register.tsx hands it the snapshot the row's provenance line names. The
// Wide surfaces show the full charts; narrower surfaces lead with actions,
// compact metrics and ranked issue titles, with details in the pane/dashboard.
import type { EngineInterface, PluginOptions, RenderElement, RenderInput, SessionUsage } from 'claude-code'
import { tr, type Language } from '../../shared/language'
import type { Snapshot } from '../../types'
import { runSnapshotCommand } from '../lib/actions'
import { sessionOptions } from '../lib/args'
import { fmtInt, fmtPct, fmtSecs } from '../lib/format'
import { horizontalRule, lineGaugeParts, sectionRule } from '../../shared/tui-widgets'
import {
  cacheEfficiency,
  DimLine,
  Comparison,
  DataQualityNote,
  HealthChips,
  issueColor,
  IssuesList,
  KpiRow,
  recordedFill,
  statusColor,
  Swimlane,
  ToolBars,
  WarningsLine,
  seriesOf,
} from './widgets'

/** The row as the hook sees it, on whichever surface. */
export type CardEvent = RenderInput<'CommandOutput'>

export type CardOptions = {
  language?: Language
  colorless?: boolean
  savedLabel?: string
  /** The plugin configuration captured by the render hook for its actions. */
  options: PluginOptions
  /** Whether the button row is drawn (where a press can land); else the dim line of `/obs` forms. */
  showButtons: boolean
  /** The viewport's columns, what the card is sized to. */
  columns: number
  /** The engine's usage for the live context fill and the cost; null where it has none. */
  usage: Snapshot['engine_usage'] | null
}

/** The columns assumed while no surface has measured. */
export const DEFAULT_COLUMNS = 80

/** From here the full layout: the series side by side and the swimlane. */
export const FULL_COLUMNS = 100

/** The button row, in order: each key is the `/obs` subcommand its press runs. */
export const BUTTONS: readonly { key: string; label: string }[] = [
  { key: 'dashboard', label: 'Dashboard' },
  { key: 'pane', label: 'Live pane' },
  { key: 'json', label: 'Export JSON' },
  { key: 'fixes', label: 'AI fixes' },
  { key: 'analyze', label: 'AI analyze' },
]

/** How many issues the full and compact cards list. */
const ISSUES_SHOWN = 5
const ISSUES_SHOWN_MINIMAL = 3

/** The cells between two series drawn side by side. */
const SERIES_GAP = 2

/** The viewport's columns, `DEFAULT_COLUMNS` while unmeasured. */
export function cardColumns(e: CardEvent): number {
  const c = e.viewport?.columns
  return c !== undefined && Number.isFinite(c) && c > 0 ? Math.floor(c) : DEFAULT_COLUMNS
}

/** Whether a button can be pressed where the row draws: the terminal's fullscreen layout, or any other surface. */
export function showsButtons(e: CardEvent): boolean {
  return e.surface !== 'terminal' || e.viewport?.isFullscreen === true
}

/** The engine's usage, null where the session has none to report. */
export async function sessionUsage($: EngineInterface): Promise<SessionUsage | null> {
  try {
    return await $.session.usage()
  } catch {
    return null
  }
}

/** The first line of the row's text, the provenance line, without its warnings (drawn in colour below). */
function provenance(text: string): string {
  const first = text.split('\n')[0] ?? ''
  const cut = first.indexOf(' · warnings:')
  return cut >= 0 ? first.slice(0, cut) : first
}

function evidenceHint(snap: Snapshot, saved: boolean, language?: Language): string {
  if (!saved) return tr(language, 'Run /obs issues for evidence and affected steps.')
  const target = sessionOptions(snap.transcript.path, snap.transcript.capture_session_id)
  // A sanitized or split command could select a different file or capture.
  if (/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(target)) return tr(language, 'Pin this saved session to inspect the evidence in Issues.')
  return `${language === 'zh-CN' ? '依据' : 'Evidence'} · /obs issues ${target}`
}

/**
 * The card: the provenance line with the snapshot's compute time, health
 * chips, the KPIs, the series (from 100 columns), tool bars, the phase
 * ribbon, the swimlane (from 100), the top issues, the bottlenecks, the
 * load warnings, and the button row or the dim line of `/obs` forms.
 */
export function renderCard($: EngineInterface, e: CardEvent, snap: Snapshot, opts: CardOptions): RenderElement {
  const els = $.ui.resolve(e)
  const { Box, Button, Text } = els
  const { usage, showButtons, colorless, language } = opts
  const t = (label: string) => tr(language, label)
  const surface = e.surface
  const full = opts.columns >= FULL_COLUMNS
  // The terminal measures the whole viewport, including the command result gutter.
  const columns = Math.max(1, opts.columns - (surface === 'terminal' ? 6 : 0))
  const plotWidth = Math.floor((columns - 2 * SERIES_GAP) / 3)
  const saved = opts.savedLabel !== undefined
  const series = full ? seriesOf({ els, surface, snap, columns: plotWidth, colorless }) : []
  const bottlenecks = snap.bottlenecks.map(b => `step ${fmtInt(b.step)} ${fmtSecs(b.duration_s)} (${b.title})`).join(' · ')
  const fill = usage?.context?.percent ?? recordedFill(snap.context, 'current')
  const cacheRow = snap.health.find(row => /cache[ _]efficiency/i.test(row.metric))
  const cacheUnavailable = cacheRow?.status === 'unavailable'
  const cacheMatch = !cacheUnavailable && cacheRow?.label ? /^([\d.]+)%$/.exec(cacheRow.label.trim()) : null
  const cachePct = cacheUnavailable ? null : cacheMatch ? Number(cacheMatch[1]) : (!cacheRow ? cacheEfficiency(snap.tokens) : null)
  const cacheTone = cacheRow ? statusColor(cacheRow.status) : (cachePct !== null && cachePct >= 70 ? 'success' : cachePct !== null && cachePct >= 40 ? 'warning' : 'error')
  const compactGauges = !full && columns >= 56 ? [
    typeof fill === 'number' && Number.isFinite(fill)
      ? { key: 'ctx', label: t('Ctx'), ratio: fill / 100, pct: fmtPct(fill), color: (fill > 85 ? 'error' : fill > 70 ? 'warning' : 'permission') as 'error' | 'warning' | 'permission' }
      : null,
    cachePct !== null && Number.isFinite(cachePct)
      ? { key: 'cache', label: t('Cache'), ratio: cachePct / 100, pct: cacheMatch ? cacheRow!.label.trim() : fmtPct(cachePct), color: (cacheTone === 'success' || cacheTone === 'warning' || cacheTone === 'error' ? cacheTone : undefined) as 'success' | 'warning' | 'error' | undefined }
      : null,
  ].filter((item): item is NonNullable<typeof item> => item !== null) : []
  const framedIssues = snap.issues.length > 0 && columns >= 46
  return (
    <Box flexDirection="column" gap={1}>
      {saved ? <Text color="warning" weight="semibold">{opts.savedLabel}</Text> : null}
      <Text dimColor>{`${provenance(e.props.text)} · ${language === 'zh-CN' ? `耗时 ${fmtInt(snap.duration_ms)} ms` : `computed in ${fmtInt(snap.duration_ms)} ms`}`}</Text>
      {showButtons ? (
        <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
          {BUTTONS.map(b => (
            <Button key={b.key} label={t(saved && b.key === 'pane' ? 'Pin in pane' : b.label)} {...(b.key === 'dashboard' ? { variant: 'primary' as const } : {})} onPress={() => runSnapshotCommand($, snap, b.key, { options: opts.options, presentation: { columns, isFullscreen: e.viewport?.isFullscreen === true } })} />
          ))}
        </Box>
      ) : (
        DimLine({ els, text: saved ? t('Use /obs pane --session with the same selection to pin this view.') : BUTTONS.map(b => `/obs ${b.key}`).join(' · ') })
      )}
      {!full && columns >= 36 ? <Text dimColor>{horizontalRule(columns, colorless)}</Text> : null}
      {HealthChips({ els, health: snap.health, language })}
      {KpiRow({ els, snap, usage: usage ?? undefined, columns, summary: !full, language })}
      {compactGauges.length ? <Box flexDirection="row" flexWrap="wrap" columnGap={3} rowGap={0}>
        {compactGauges.map(g => {
          const parts = lineGaugeParts(g.ratio, 10, colorless)
          return <Text key={`card-gauge:${g.key}`}>
            <Text dimColor>{`${g.label} `}</Text>
            {parts.filled ? <Text color={g.color}>{parts.filled}</Text> : null}
            {parts.unfilled ? <Text dimColor>{parts.unfilled}</Text> : null}
            <Text color={g.color} weight="semibold">{` ${g.pct}`}</Text>
          </Text>
        })}
      </Box> : null}
      {Comparison({ els, snap })}
      {DataQualityNote({ els, snap, language })}
      <Box flexDirection="column" {...(framedIssues ? { borderStyle: 'round', borderColor: issueColor(snap.issues[0]!), paddingX: 1 } : {})}>
        <Text weight="semibold">{t('Top issues')}</Text>
        {IssuesList({ els, issues: snap.issues, limit: full ? ISSUES_SHOWN : ISSUES_SHOWN_MINIMAL, total: snap.counts.issues, summary: !full, live: !saved, language, colorless })}
        {!full && snap.issues.length ? <Text dimColor wrap="wrap">{evidenceHint(snap, saved, language)}</Text> : null}
      </Box>
      {WarningsLine({ els, warnings: snap.trajviz.warnings })}
      {full ? <Text dimColor>{sectionRule(t('Trends'), columns, '', colorless)}</Text> : null}
      {full ? (
        <Box key="charts" flexDirection="row" flexWrap="wrap" columnGap={SERIES_GAP} rowGap={1} mono>
          {series.map(chart => <Box width={plotWidth} flexShrink={0} flexDirection="column">{chart}</Box>)}
        </Box>
      ) : null}
      {full ? <Text dimColor>{sectionRule(t('Tools'), columns, '', colorless)}</Text> : null}
      {full ? ToolBars({ els, language, byTool: snap.tools.by_tool, width: columns, colorless }) : null}
      {full ? <Text dimColor>{sectionRule(t('Agents & phases'), columns, '', colorless)}</Text> : null}
      {full ? Swimlane({ els, language, surface, phases: snap.phases, lanes: snap.swimlane.lanes, total: snap.swimlane.total_steps, columns, colorless }) : null}
      {bottlenecks ? <Text><Text dimColor>{`${t('Bottlenecks')}: `}</Text>{snap.bottlenecks.map((b, i) => <Text key={`cb:${i}`}>{i > 0 ? <Text dimColor> · </Text> : null}<Text dimColor>{`${language === 'zh-CN' ? '步骤' : 'step'} ${fmtInt(b.step)} `}</Text><Text color="warning" weight="semibold">{fmtSecs(b.duration_s)}</Text><Text dimColor>{` (${b.title})`}</Text></Text>)}</Text> : null}
    </Box>
  )
}
