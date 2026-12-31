import { type Language } from './shared/language.js'
import { caption } from './ui-language.js'
import type { RGBA } from '@opentui/core'
import { createMemo, For, Show } from 'solid-js'
import { healthRowTone, metricTone, type Tone } from './presentation.js'
import { statusIcon, UNKNOWN } from './shared/display.js'
import { activityDirection, activityRows, cellWidth, clipCells, failureBadge, lineGaugeParts, sectionRuleParts, sessionReadings } from './shared/tui-widgets.js'
import { SectionBand } from './tui-frame.js'
import { duration, metricName, metrics, safeText } from './tui-model.js'
import type { Snapshot } from './types.js'

type Measure = { label: string; value: string; tone: Tone; ratio?: number }
type TerminalReadout = {
  lang?: Language
  snapshot: Snapshot
  width: number
  color(tone: Tone | 'muted'): string | RGBA
  ascii?: boolean
}
function signalTone(value: 'success' | 'warning' | 'error' | undefined): Tone {
  return value === 'error' ? 'danger' : value ?? 'neutral'
}
const size = (item: Measure) => cellWidth(item.label) + 1 + cellWidth(item.value)

/** Allocate tracks only from leftover cells. A value always takes precedence over its bar. */
function grid(items: Measure[], width: number, maxColumns: number, ascii: boolean) {
  const gap = 3
  const minimum = Math.max(1, ...items.map(size))
  const columns = Math.min(maxColumns, Math.max(1, Math.floor((width + gap) / (minimum + gap))))
  const cells = Math.min(Math.max(minimum, maxColumns === 2 ? 41 : 24), Math.floor((width + gap) / columns) - gap)
  return items.map(item => {
    const space = cells - size(item)
    const track = item.ratio !== undefined && space >= 6 ? Math.min(18, space - 1) : 0
    const bar = track ? lineGaugeParts(item.ratio, track, ascii) : undefined
    return { ...item, cells, bar, pad: ' '.repeat(Math.max(0, space - track)) }
  })
}

/** Both OpenCode terminals show one reading per metric. Tool volume is distinct
 * from the failed-call count, even when the health verdict counts other errors. */
export function TerminalHealth(props: TerminalReadout & { summary?: boolean }) {
  const model = createMemo(() => {
    const snap = props.snapshot, ascii = !!props.ascii
    const width = Math.max(1, Math.floor(props.width))
    const icon = (tone: Tone) => {
      const mark = statusIcon(tone)
      if (ascii && mark === '✓') return '+ '
      if (ascii && mark === '×') return 'x '
      return mark ? mark + ' ' : ''
    }
    const failed = snap.tools.failed
    const failures = failureBadge(failed, props.lang, ascii)
    const readings = sessionReadings(snap)
    const p95 = duration(snap.timing.p95_step_s)
    const badge = [failures, !props.summary && p95 !== UNKNOWN && 'p95 ' + p95].filter(Boolean).join(' · ')
    const title = caption(props.lang, 'Session')
    const overflow = badge && !sectionRuleParts(title, width, badge, ascii).badge
    const summary: Measure[] = [], signals: Measure[] = []
    let cache: Measure | undefined
    for (const { label, value } of metrics(snap)) {
      if (props.summary && (label === 'Agents' || label === 'Cache read')) continue
      if (label === 'Context' || label.startsWith('Cache')) {
        const tone = label === 'Cache efficiency' ? signalTone(readings.cacheTone) : metricTone(snap, label)
        const reading = label === 'Cache efficiency' ? readings.cache ?? UNKNOWN : value
        const pct = /^([<>]?)(\d+(?:\.\d+)?)%$/.exec(reading)
        // In the dock pair the recorded cache verdict with cost. Keep the
        // context gauge and success rate side by side on the first line.
        const compactCache = props.summary && label === 'Cache efficiency'
        const ratio = pct && !compactCache
          ? (pct[1] === '>' ? 0.999 : pct[1] === '<' ? 0.001 : Number(pct[2]) / 100)
          : undefined
        const item = {
          label: label === 'Cache efficiency' && (width < 80 || compactCache) ? 'Cache' : label,
          value: (reading === UNKNOWN ? '' : icon(tone)) + reading, tone,
          ratio,
        }
        if (compactCache) cache = item
        else signals.push(item)
      } else {
        summary.push({ label, value, tone: label === 'Tools' ? 'info' : metricTone(snap, label) })
      }
    }
    // A missing or stale health label must not mask the measured success rate.
    const toolTone = signalTone(readings.toolTone)
    signals.push({ label: 'Tool success', value: icon(toolTone) + readings.success, tone: toolTone })
    for (const row of snap.health) {
      if (props.summary) break
      const name = metricName(row.metric).replace(/\s+/g, ' ').trim()
      if (/^(cache ?efficiency|tool ?success|context|context usage|context pressure)$/i.test(name)) continue
      const tone = healthRowTone(snap, row)
      if (/^errors$/i.test(name) && tone !== 'neutral' && row.label === String(failed) && !snap.tools.unknown) continue
      const value = tone === 'neutral' ? UNKNOWN : safeText(row.label).replace(/\s+/g, ' ').trim()
      const narrow = width < 68
      signals.push({
        label: narrow && /^throughput$/i.test(name) ? 'Rate' : name.replace(/^./, c => c.toUpperCase()),
        value: value === UNKNOWN ? UNKNOWN : icon(tone) + (narrow ? value.replace(' gen tok/s', ' tok/s') : value),
        tone: value === UNKNOWN ? 'neutral' : tone,
      })
    }
    if (cache) summary.push(cache)
    for (const item of [...summary, ...signals]) item.label = caption(props.lang, item.label)
    return { title, badge, overflow, failed,
      health: grid(signals, width, 2, ascii), stats: grid(summary, width, props.summary ? 2 : 3, ascii) }
  })
  return <box flexDirection="column" flexShrink={0}>
    <SectionBand title={model().title} width={props.width} ascii={props.ascii} text={props.color('neutral')}
      muted={props.color('muted')} badge={model().badge} badgeColor={props.color(model().failed ? 'danger' : 'muted')} />
    <Show when={model().overflow}><text fg={props.color(model().failed ? 'danger' : 'muted')}>{model().badge}</text></Show>
    <box flexDirection="row" flexWrap="wrap" flexShrink={0} columnGap={3}>
      <For each={model().health}>{item => <text width={item.cells} wrapMode="word" flexShrink={0}>
        <span style={{ fg: props.color('muted') }}>{item.label + ' '}</span>
        <Show when={item.bar}>{bar => <>
          <span style={{ fg: props.color(item.tone) }}>{bar().filled}</span>
          <span style={{ fg: props.color('muted') }}>{bar().unfilled}</span>
        </>}</Show>
        <span style={{ fg: props.color(props.summary && item.tone === 'info' ? 'neutral' : item.tone) }}>{item.pad}<Show when={props.summary} fallback={item.value}><b>{item.value}</b></Show></span>
      </text>}</For>
    </box>
    <box flexDirection="row" flexWrap="wrap" flexShrink={0} columnGap={3}>
      <For each={model().stats}>{item => <text width={item.cells} wrapMode="word" flexShrink={0}>
        <span style={{ fg: props.color('muted') }}>{item.label + ' '}</span>
        <Show when={item.bar}>{bar => <>
          <span style={{ fg: props.color(item.tone) }}>{bar().filled}</span>
          <span style={{ fg: props.color('muted') }}>{bar().unfilled}</span>
        </>}</Show>
        <span style={{ fg: props.color(props.summary && item.tone === 'info' ? 'neutral' : item.tone) }}>{item.pad}<Show when={props.summary} fallback={item.value}><b>{item.value}</b></Show></span>
      </text>}</For>
    </box>
  </box>
}

/** The dock keeps just the two measured peaks. Fullscreen owns the longer
 * breakdown. Both the label and the plot lead to the same original step. */
export function TerminalActivity(props: TerminalReadout & { rows: number; inspect(step: number): void; patterns(): void }) {
  const rows = createMemo(() => activityRows(props.snapshot, props.width - 2, props.ascii, props.lang))
  const insight = createMemo(() => {
    if (props.rows < 22 || props.width < 40) return
    const { insights, insights_zh } = props.snapshot.patterns
    const top = (props.lang === 'zh-CN' ? insights_zh ?? insights : insights)?.[0]
    if (!top) return
    const link = '[4 ' + caption(props.lang, 'Patterns') + ']'
    return {
      link,
      title: clipCells(safeText(top.title).replace(/\s+/g, ' '), props.width - cellWidth(link) - 1, props.ascii),
      evidence: clipCells(safeText(top.evidence).replace(/\s+/g, ' '), props.width * 2 - 2, props.ascii),
    }
  })
  return <Show when={rows().length || insight()}>
    <box flexDirection="column" flexShrink={0}>
      <Show when={rows().length}>
        <SectionBand title={caption(props.lang, 'Activity')} width={props.width} ascii={props.ascii}
          text={props.color('neutral')} muted={props.color('muted')} badge={activityDirection(props.lang, !!props.ascii)} />
        {/* Leave monochrome traces separated so they cannot read as a stack. */}
        <box flexDirection="column" gap={props.ascii || process.env.NO_COLOR !== undefined ? 1 : 0} flexShrink={0}>
          <For each={rows()}>{row =>
            <text fg={props.color('muted')} wrapMode="none" truncate onMouseDown={() => props.inspect(row.step)}>
              <span style={{ fg: props.color('info') }}><b>{row.kind === 'time' ? 't ' : 'u '}</b></span>
              {row.label + ' '}<span style={{ fg: props.color(row.kind === 'time' ? 'info' : 'success') }}>{row.chart}</span>
              <span style={{ fg: props.color('neutral') }}>{' ' + row.peak}</span>
            </text>
          }</For>
        </box>
      </Show>
      <Show when={insight()}>{pattern =>
        <box marginTop={rows().length ? 1 : 0} flexDirection="column" flexShrink={0} onMouseDown={props.patterns}>
          <text fg={props.color('neutral')} wrapMode="none" truncate>
            <span style={{ fg: props.color('info') }}>{pattern().link + ' '}</span><b>{pattern().title}</b>
          </text>
          <text fg={props.color('muted')} wrapMode="word">{pattern().evidence}</text>
        </box>
      }</Show>
    </box>
  </Show>
}
