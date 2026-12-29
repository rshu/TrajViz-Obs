import { uiText, type Language } from './shared/language.js'
import { caption } from './ui-language.js'
import { For, Show, createMemo } from 'solid-js'
import type { HueScale, ResolvedTheme } from '@opencode/theme/tui'
import type { RGBA } from '@opentui/core'
import { contrastOn, legibleShade } from './tui-colors.js'
import { charts } from './charts.js'
import { compact, duration, latestPhaseLabel, percent, quantity, safeText } from './tui-model.js'
import type { Fragment, Tone } from './presentation.js'
import type { Snapshot } from './types.js'

type Color = string | RGBA
export type TerminalPalette = { base: Color; muted: Color; enabled: boolean; ascii: boolean; tone(tone?: Tone): Color; category(index: number): Color }

export function terminalPalette(theme: ResolvedTheme): TerminalPalette {
  const ascii = process.env.TERM === 'dumb', enabled = process.env.NO_COLOR === undefined && !ascii
  const contrast = contrastOn(theme.background?.base)
  const readable = (preferred: Color, scale?: Readonly<Record<number, Color>>, minimum = 4.5): Color => {
    if (!contrast) return preferred
    if (contrast(preferred) >= minimum) return preferred
    // Stay on the theme's own hue ramp, choosing its nearest readable shade.
    const candidates = scale ? Object.entries(scale).sort(([a], [b]) => Math.abs(Number(a) - 500) - Math.abs(Number(b) - 500)).map(([, color]) => color)
      : typeof preferred !== 'string' && theme.source?.(preferred) ? [1, 2, 3, 4, 5, 6, 7, 8].flatMap(step => [theme.decrease(preferred, step), theme.increase(preferred, step)]) : []
    return candidates.find(color => contrast(color) >= minimum) ?? theme.text.base
  }
  const color = (tone: Tone = 'neutral'): Color => {
    if (!enabled) return theme.text.base
    // A larger margin keeps categorical text readable after ANSI256 rounding.
    if (tone === 'agent') return readable(theme.hue?.accent?.[500] ?? theme.text.base, theme.hue?.accent, 7)
    // The 2.5 light theme supplies a literal amber with insufficient contrast.
    // Blend toward its text color before trying the near-black end of the ramp.
    if (tone === 'warning') {
      const hues: Partial<Record<string, HueScale>> = theme.hue ?? {}
      const ramp = hues.warning ?? hues.amber ?? hues.orange
      const preferred = theme.text.feedback?.warning?.base ?? theme.text.base
      if (contrast && ramp && readable(preferred) === theme.text.base && preferred !== theme.text.base) {
        const shade = legibleShade(preferred, theme.text.base, contrast)
        if (shade) return shade
      }
      return readable(preferred, ramp)
    }
    return tone === 'neutral' ? theme.text.base : readable(theme.text.feedback?.[tone === 'danger' ? 'error' : tone]?.base ?? theme.text.base)
  }
  return { base: theme.text.base, muted: enabled ? readable(theme.text.muted) : theme.text.base, enabled, ascii, tone: color,
    category: index => {
      if (!enabled) return theme.text.base
      const scale = theme.categorical?.[index % (theme.categorical?.length || 1)]
      return scale?.[500] ? readable(scale[500], scale, 7) : color(['info','success','warning','agent'][index % 4] as Tone)
    } }
}

/** Terminal-cell clipping keeps a wide grapheme intact and never emits control codes. */
export function chartLabel(value: string, columns: number, ascii = false): string {
  const clean = safeText(value).replace(/\s+/g, ' ').trim(), suffix = ascii ? '~' : '…'
  if (Bun.stringWidth(clean) <= columns) return clean
  let clipped = ''
  for (const {segment} of new Intl.Segmenter(undefined, {granularity:'grapheme'}).segment(clean)) {
    if (Bun.stringWidth(clipped + segment + suffix) > columns) break
    clipped += segment
  }
  return columns > 0 ? clipped + suffix : ''
}

export function TerminalText(props: { palette: TerminalPalette; children?: string; fragments?: Fragment[]; tone?: Tone; muted?: boolean }) {
  return <text fg={props.muted ? props.palette.muted : props.palette.tone(props.tone)} wrapMode="word" flexShrink={0}>
    <Show when={props.fragments} fallback={safeText(props.children ?? '')}>
      <For each={props.fragments}>{fragment => <span style={{fg:props.palette.tone(fragment.tone)}}><Show when={fragment.emphasis} fallback={fragment.text}><b>{fragment.text}</b></Show></span>}</For>
    </Show>
  </text>
}

type Cell = { text: string; color?: Color }
const glyphs = '▁▂▃▄▅▆▇█'
const level = (value: number | null, max: number | null, ascii: boolean): string => {
  if (value === null) return ' '
  if (value === 0) return '_'
  return (ascii ? '.:-=+*#@' : glyphs)[Math.min(7, Math.max(0, Math.round(value / (max || value) * 8) - 1))]!
}

/** Compact charts share actual work-step bins; no horizontal position implies wall time. */
export function TerminalCharts(props: { lang?: Language; snapshot: Snapshot; width: number; palette: TerminalPalette; mode: 'overview'|'tools'|'agents'|'context'; compact?: boolean; summary?: boolean; onRun?(args: string): void }) {
  const t = (label: string) => caption(props.lang, label)
  const zh = () => props.lang === 'zh-CN'
  const width = () => Math.max(8, Math.floor(props.width))
  const margin = createMemo(() => {
    const limit = Math.floor(width() * 0.4)
    if (props.mode !== 'tools') return Math.min(12, Math.max(5, limit))
    const longest = Math.max(8, ...props.snapshot.tools.by_tool.slice(0, 8).map(tool => Bun.stringWidth(safeText(tool.tool))))
    return Math.min(32, longest + 1, Math.max(5, limit))
  })
  const hasUnknown = createMemo(() => props.snapshot.tools.by_tool.slice(0, 8).some(tool => tool.unknown === null || !!tool.unknown))
  // Narrow panes keep counts under the bars. Once there is room, align
  // every count under its own heading so the ranking is one row per tool.
  const toolStats = () => props.mode === 'tools' && width() >= 48 ? 15 + (hasUnknown() ? 9 : 0) : 0
  // Keep all six Overview traces on one step axis. A peak column belongs to
  // each of them, or none when the pane is too narrow.
  const peakWidth = () => props.mode === 'overview' && width() >= 24 ? 7 : 0
  const condensed = () => (props.compact || props.summary) && peakWidth() > 0
  const columns = () => Math.max(1, Math.min(48, width() - margin() - peakWidth() - toolStats()))
  const model = createMemo(() => charts(props.snapshot, columns()))
  const text = (value: string, tone?: Tone) => <TerminalText palette={props.palette} tone={tone}>{value}</TerminalText>
  const Row = (row: { label: string; cells: Cell[]; peak?: string }) => <box flexDirection="row" flexShrink={0} width={props.mode === 'tools' && toolStats() ? margin() + columns() : width() - toolStats()}>
    <text width={margin()} truncate wrapMode="none" fg={props.palette.muted} flexShrink={0}>{chartLabel(row.label,margin() - 1,props.palette.ascii)}</text>
    <text width={Math.min(columns(), row.cells.length)} wrapMode="none" flexShrink={0} fg={props.palette.base}><For each={row.cells}>{cell => <span style={{fg:cell.color ?? props.palette.base}}>{cell.text}</span>}</For></text>
    <Show when={peakWidth() && row.peak}>{peak => <text width={peakWidth()} wrapMode="none" truncate fg={props.palette.muted}>{` ${peak()}`}</text>}</Show>
  </box>
  const axis = () => {
    const range = `#${model().axis.start}–#${model().axis.end}`
    const bins = model().tokens.bins.length
    if (zh()) {
      const available = margin() + bins
      const label = chartLabel('步骤 ' + range, available, props.palette.ascii)
      return text(peakWidth() ? label + ' '.repeat(Math.max(0, available - Bun.stringWidth(label))) + ' 峰值' : label, 'info')
    }
    if (!peakWidth()) return text(`Work steps ${range} · ${bins} bins`, 'info')
    const full = `Steps ${range}` + (bins < model().axis.end + 1 ? ` · ${bins} bins` : '')
    const span = margin() + bins
    const label = Bun.stringWidth(full) <= span ? full : chartLabel(`Steps ${range}`, Math.max(4, span), props.palette.ascii)
    return text(`${label.padEnd(span)} peak`, 'info')
  }
  // Each bin plots a single real step. The four channels share one scale,
  // while their labels show individual peaks among those plotted steps.
  const keys = [['fresh','Fresh'],['cache_read','Cache read'],['cache_write','Cache write'],['output','Output']] as const
  const peaks = createMemo(() => keys.map(([key]) => Math.max(...model().tokens.bins.map(bin => bin[key] ?? -1))))
  const tokenScale = createMemo(() => Math.max(...peaks()))
  const missing = () => props.palette.ascii ? '-' : '—'
  const Marks = (input: { cells: string[]; kind?: 'Outlier' | 'Compaction'; tone?: Tone; zero: boolean }) => {
    const description = () => input.kind === 'Outlier' ? zh() ? '! 异常值' : '! outlier' : input.kind === 'Compaction' ? zh() ? 'C 压缩' : 'C compaction' : ''
    const legend = () => [
      input.cells.includes('!') || input.cells.includes('C') ? description() : '',
      input.cells.includes(missing()) ? missing() + (zh() ? ' 数据不完整' : ' incomplete') : '',
      input.cells.includes('*') ? zh() ? `* ${t(input.kind ?? 'Flags')} + 数据不完整` : `* ${input.kind?.toLowerCase()} + incomplete` : '',
      input.zero ? zh() ? '_ 零' : '_ zero' : '',
    ].filter(Boolean).join(' · ')
    // In compact mode a row with only one kind of flag is its own key.
    const label = () => condensed() && margin() >= 11 && legend() === description() ? input.kind : undefined
    return <>
      <Show when={input.cells.some(cell => cell !== ' ')}>
        <Row label={t(label() ?? 'Flags')} cells={input.cells.map(mark => ({text:mark, color:props.palette.tone(mark===missing()?'warning':input.tone)}))} />
      </Show>
      <Show when={!label() && legend()}>{value => text(value())}</Show>
    </>
  }
  const Tokens = () => <box flexDirection="column" flexShrink={0}>
    {text(t('Tokens / step · shared scale'), 'info')}
    <For each={keys}>{([key, label], index) => {
      const peak = () => peaks()[index()]!
      return <Row label={zh() ? t(label) : margin() < 12 ? label.replace('Cache ', 'C. ') : label} peak={peak() < 0 ? '—' : compact(peak())}
        cells={model().tokens.bins.map(bin => ({text:level(bin[key], tokenScale(), props.palette.ascii), color:props.palette.category(index())}))} />
    }}</For>
    <Marks cells={model().tokens.bins.map(bin => bin.unknown ? missing() : ' ')}
      zero={model().tokens.bins.some(bin => keys.some(([key]) => bin[key] === 0))} />
  </box>
  // The docked pane only needs the magnitude of each step. Fullscreen
  // retains the component traces. A partial sum is never a measured total.
  const TokenTotals = () => {
    const totals = createMemo(() => model().tokens.bins.map(bin => bin.total))
    const peak = () => Math.max(-1, ...totals().map(value => value ?? -1))
    return <>
      <Row label={t('Tokens/step')} peak={peak() < 0 ? missing() : compact(peak())}
        cells={totals().map(value => ({text:level(value,peak(),props.palette.ascii),color:props.palette.tone('success')}))} />
      <Marks cells={model().tokens.bins.map(bin => bin.unknown ? missing() : ' ')} zero={totals().includes(0)} />
    </>
  }
  const Durations = () => <box flexDirection="column" flexShrink={0}>
    <Show when={!condensed()}>{text(peakWidth() ? t('Step time') : `${t('Step time')} · ${t('peak')} ${duration(model().durations.max)}`, 'info')}</Show>
    <Row label={t(condensed() ? 'Step time' : 'Seconds')} peak={duration(model().durations.max)}
      cells={model().durations.bins.map(bin=>({text:level(bin.seconds,model().durations.max,props.palette.ascii),color:props.palette.tone(bin.outlier?'warning':'info')}))} />
    <Marks cells={model().durations.bins.map(bin=>bin.outlier?bin.unknown?'*':'!':bin.unknown?missing():' ')}
      kind="Outlier" tone="warning" zero={model().durations.bins.some(bin => bin.seconds === 0)} />
  </box>
  const Context = () => <box flexDirection="column" flexShrink={0}>
    <Show when={!condensed()}>{text(peakWidth() ? t('Context occupancy') : `${t('Context occupancy')} · ${zh() ? '每组峰值' : 'peak per bin'} ${percent(model().context.max)}`, 'info')}</Show>
    <Row label={t(condensed() ? 'Context' : '% window')} peak={percent(model().context.max)}
      cells={model().context.bins.map(bin => ({
        text: level(bin.max, 100, props.palette.ascii),
        color: props.palette.tone(bin.max !== null && bin.max >= 90 ? 'danger' : bin.max !== null && bin.max >= 80 ? 'warning' : 'info'),
      }))} />
    <Marks cells={model().context.bins.map(bin=>bin.compactions.length?bin.unknown?'*':'C':bin.unknown?missing():' ')}
      kind="Compaction" tone="agent" zero={model().context.bins.some(bin => bin.max === 0)} />
    <Show when={!condensed()}>
      {text(`${t('Window')}: ${compact(model().context.window)} · ${t(safeText(model().context.windowSource))}`)}
      <Show when={model().context.windowNote}>{text(safeText(model().context.windowNote!))}</Show>
    </Show>
  </box>
  const Tools = () => <box flexDirection="column" flexShrink={0}>
    <Show when={toolStats()} fallback={text(`${zh() ? '工具调用 · 前 8 项' : 'Tool calls · top 8'} · ${props.palette.ascii ? 'x' : '×'} ${zh() ? '失败' : 'failed'}`, 'info')}>
      {text(zh() ? '工具排名' + ' '.repeat(Math.max(0, margin() + columns() - 8)) + '   调用    失败' + (hasUnknown() ? '     未知' : '')
        : 'Top tools'.padEnd(margin() + columns()) + '  Calls  Failed' + (hasUnknown() ? '  Unknown' : ''), 'info')}
    </Show>
    <For each={model().tools} fallback={text(t('No recorded tool calls.'))} >{tool => {
      const count = tool.calls>0?Math.max(1,Math.round(tool.calls / (model().toolMax || 1) * columns())):0
      const failures = Math.min(tool.calls, tool.errors ?? 0)
      const unknown = Math.min(tool.calls - failures, tool.errors === null ? tool.calls : tool.unknown ?? tool.calls)
      // A rare failure still needs a visible marker when the bar is rounded
      // to terminal cells. The numeric columns give the measured counts.
      const cellsPerCall = count / Math.max(1, tool.calls)
      const failed = failures ? Math.max(1, Math.round(failures * cellsPerCall)) : 0
      const known = Math.max(failed, Math.round((tool.calls - unknown) * cellsPerCall))
      const cells = Array.from({length:columns()},(_,index):Cell=> {
        if(index>=count)return {text:' '}
        const state = index >= known ? 'neutral' : index >= known - failed ? 'danger' : 'success'
        // One end marker keeps a long run of failures legible without
        // turning the entire row into a wall of crosses in monochrome.
        const stroke = props.palette.ascii ? '#' : '━'
        const tail = props.palette.ascii ? 'x' : '×'
        const glyph = state === 'neutral' ? missing()
          : state === 'danger' ? (index === known - 1 ? tail : props.palette.ascii ? '=' : '─') : stroke
        return {text:glyph,color:props.palette.tone(state)}
      })
      const frags: Fragment[] = [{ text: uiText(props.lang, quantity(tool.calls, 'call')) }]
      if (tool.errors === null || tool.errors > 0) {
        frags.push({ text: ' · ' }, { text: uiText(props.lang, `${compact(tool.errors)} failed`), tone: tool.errors !== null && tool.errors > 0 ? 'danger' : 'neutral' })
      }
      if (tool.unknown === null || tool.unknown > 0) frags.push({ text: ` · ${compact(tool.unknown)} ${zh() ? '未知' : 'unknown'}` })
      return <box flexDirection={toolStats() ? 'row' : 'column'} flexShrink={0}>
        <Row label={tool.name} cells={cells}/>
        <Show when={toolStats()} fallback={
          <box paddingLeft={width() >= margin() + 18 ? margin() : 0} flexShrink={0}>
            <TerminalText palette={props.palette} fragments={frags}/>
          </box>
        }>
          <text fg={props.palette.base} wrapMode="none">
            {compact(tool.calls).padStart(7)}
            <span style={{fg:failures ? props.palette.tone('danger') : props.palette.muted}}>{compact(tool.errors).padStart(8)}</span>
            <Show when={hasUnknown()}><span style={{fg:props.palette.muted}}>{compact(tool.unknown).padStart(9)}</span></Show>
          </text>
        </Show>
      </box>
    }}</For>
    <Show when={props.onRun} fallback={text(zh() ? '/obs view tool_usage 查看完整工具排名。' : '/obs view tool_usage for the full ranking.')}>{run =>
      <text fg={props.palette.tone('info')} onMouseDown={() => run()('view tool_usage')}>[v {t('Full tool ranking')}]</text>
    }</Show>
  </box>
  const Agents = () => <box flexDirection="column" flexShrink={0}>
    {text(t('Agent work-step activity'), 'info')}
    <For each={model().agents} fallback={text(t('No recorded activity lanes.'))} >{(lane,index)=><Row label={lane.label} cells={lane.bins.map(value=>({text:value>0?props.palette.ascii?'#':'━':' ',color:props.palette.category(index())}))}/>}</For>
    <TerminalText palette={props.palette} muted>{zh() ? '空白表示未记录到活动。' : 'Active work steps; blank means no recorded activity.'}</TerminalText>
    <Show when={props.onRun} fallback={text(`${model().omittedLanes ? (zh() ? `${model().omittedLanes} 条更多泳道 · ` : quantity(model().omittedLanes, 'more lane') + ' · ') : ''}/obs view agent_swimlane`)}>{run =>
      <box flexDirection="row" flexWrap="wrap" columnGap={1} flexShrink={0}>
        <Show when={model().omittedLanes}><TerminalText palette={props.palette} muted>{(zh() ? `${model().omittedLanes} 条更多泳道` : quantity(model().omittedLanes, 'more lane')) + ' ·'}</TerminalText></Show>
        <text fg={props.palette.tone('info')} onMouseDown={() => run()('view agent_swimlane')}>[v {t('Agent swimlane')}]</text>
      </box>
    }</Show>
  </box>
  return <box id={`obs-charts-${props.mode}`} flexDirection="column" gap={props.compact || props.summary ? 0 : 1} flexShrink={0}>
    <Show when={props.mode!=='tools'}>{axis()}</Show>
    <Show when={props.mode==='overview'}>
      <Show when={props.summary} fallback={<Tokens/>}><TokenTotals/></Show>
      <Durations/><Context/>
      <Show when={props.snapshot.counts.agents > 1}>{text(zh() ? '步骤耗时不含等待子智能体的时间，完整耗时见时间线。' : 'Step time excludes recorded subagent waits. See Timeline for full duration.')}</Show>
      <Show when={model().durations.bins.some(bin=>bin.outlier)}>{text(`${zh() ? '异常步骤 · ' : 'Outlier steps: '}${model().durations.bins.flatMap(bin=>bin.outliers).join(', ')}`)}</Show>
      <Show when={latestPhaseLabel(props.snapshot, props.lang)}>{label=>text(label(),'agent')}</Show>
    </Show>
    <Show when={props.mode==='context'}><Context/></Show>
    <Show when={props.mode==='tools'}><Tools/></Show>
    <Show when={props.mode==='agents'}><Agents/></Show>
  </box>
}
