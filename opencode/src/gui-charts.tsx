import { type Language } from './shared/language.js'
import { caption } from './ui-language.js'
import { For, Show, createMemo, createSignal, createUniqueId, onCleanup, onMount, type JSX } from 'solid-js'
import { charts } from './charts.js'
import { compact, latestPhaseLabel, safeText } from './tui-model.js'
import type { Snapshot } from './types.js'

type Model = ReturnType<typeof charts>
type Geometry = { width: number; height: number; left: number; right: number; top: number; bottom: number; x(step: number): number; y(value: number, maximum: number): number }
export const chartStyles = `
.obs-chart{--obs-output:light-dark(#b43176,#ff9bce);--obs-context:light-dark(#04746d,#53dccc)}
.obs-chart-title{display:flex;align-items:center;justify-content:space-between;gap:4px;flex-wrap:wrap;margin:0 0 6px}
.obs-chart .obs-chart-title h4{margin:0}
.obs-chart .obs-button{padding:2px 7px;min-height:25px;font-size:12px;color:var(--obs-info)}
.obs-chart-plot{position:relative}
.obs-chart-plot[role=slider]{cursor:crosshair}
.obs-chart-plot:focus-visible{outline:2px solid var(--obs-info);outline-offset:2px;border-radius:4px}
.obs-chart-tip{position:absolute;z-index:1;pointer-events:none;max-width:min(88%,300px);box-sizing:border-box;padding:5px 8px;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:5px;box-shadow:0 2px 8px #0002;background:light-dark(#fff,#222);color:light-dark(#222,#fff);font-size:12px;line-height:1.35;white-space:pre-line;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
`
const colors = { fresh: 'var(--obs-info)', cache_read: 'var(--obs-success)', cache_write: 'var(--obs-warning)', output: 'var(--obs-output)', context: 'var(--obs-context)', unknown: 'var(--obs-neutral)' }
const laneColors = ['var(--obs-agent)', colors.fresh, colors.cache_read, colors.cache_write, colors.output, colors.context, 'light-dark(#b14524,#ff9d82)', 'light-dark(#6552c7,#ada6ff)']
const channelNames = { fresh: 'Fresh input', cache_read: 'Cache read', cache_write: 'Cache written', output: 'Output' }
const channels = ['fresh', 'cache_read', 'cache_write', 'output'] as const
const precise = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 15 })
const rounded = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4 })
const number = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? '—'
  : Number.isInteger(value) ? value.toLocaleString() : precise.format(value)
const axisNumber = (value: number) => Math.abs(value) >= 1000 ? compact(value) : rounded.format(value)
function range(bin: { start: number; end: number; step: number | null }, lang?: Language) {
  if (bin.start === bin.end) return caption(lang, 'Step ' + bin.start)
  const sample = bin.step == null ? '' : (lang === 'zh-CN' ? ' · 取样于步骤 ' : ' · sample at step ') + bin.step
  return caption(lang, 'Steps') + ' ' + bin.start + '–' + bin.end + sample
}
const labelWidth = (g: Geometry) => Math.min(260, Math.round(g.width * .36))
function rowLabel(value: string, width: number) {
  const chars = Array.from(safeText(value))
  let used = 0
  for (const [index, char] of chars.entries()) {
    used += /[^\x00-\xff]/.test(char) ? 11 : /[WM@]/.test(char) ? 9 : 6
    if (used > width - 8) return chars.slice(0, Math.max(1, index - 1)).join('') + '…'
  }
  return chars.join('')
}

// A single keyboard stop per plot. Pointer movement snaps to a step or activity
// range across the whole plot, even when the visible mark is just a pixel wide.
type Point = { x: number; end?: number; y?: number; text: string }
function Frame(props: {
  lang?: Language
  title: string; description: string; caption?: string; height?: number; empty?: string; action?: JSX.Element
  legend?: { label: string; color: string }[]; axis?: Model['axis']
  points(g: Geometry): Point[]; children(g: Geometry): JSX.Element
}) {
  const [width, setWidth] = createSignal(480)
  const [highlight, setHighlight] = createSignal(false)
  const [index, setIndex] = createSignal(0)
  const id = createUniqueId()
  let host: HTMLDivElement | undefined
  onMount(() => {
    if (!host) return
    const resize = () => setWidth(Math.max(220, Math.round(host!.clientWidth)))
    resize()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(resize)
    observer.observe(host)
    onCleanup(() => observer.disconnect())
  })
  const geometry = createMemo((): Geometry => {
    const w = width(), h = props.height ?? 156, left = 44, right = w - 12, top = 32, bottom = h - 26
    const axis = props.axis ?? { start: 0, end: 1 }, span = axis.end - axis.start + 1
    return { width: w, height: h, left, right, top, bottom,
      x: step => left + (step - axis.start + 0.5) / span * (right - left),
      y: (value, maximum) => bottom - Math.max(0, value) / Math.max(maximum, Number.MIN_VALUE) * (bottom - top) }
  })
  const points = createMemo(() => props.empty ? [] : props.points(geometry()))
  const position = () => Math.min(index(), points().length - 1)
  const current = () => points()[position()]
  const inspect = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    if (!points().length || !bounds.width || !bounds.height) return
    const x = (event.clientX - bounds.left) / bounds.width * geometry().width
    const y = (event.clientY - bounds.top) / bounds.height * geometry().height
    let match = 0, dy = Infinity, dx = Infinity
    for (const [i, point] of points().entries()) {
      const row = Math.abs((point.y ?? y) - y), gap = Math.max(0, point.x - x, x - (point.end ?? point.x))
      if (row < dy || (row === dy && gap < dx)) { match = i; dy = row; dx = gap }
    }
    setIndex(match)
    setHighlight(true)
  }
  const navigate = (event: KeyboardEvent) => {
    if (!points().length || event.altKey || event.metaKey || event.ctrlKey) return
    const last = points().length - 1
    const next = () => setIndex(Math.min(last, position() + 1))
    const previous = () => setIndex(Math.max(0, position() - 1))
    switch (event.key) {
      case 'Home': setIndex(0); break
      case 'End': setIndex(last); break
      case 'ArrowLeft': previous(); break
      case 'ArrowRight': next(); break
      case 'ArrowDown': current()?.y === undefined ? previous() : next(); break
      case 'ArrowUp': current()?.y === undefined ? next() : previous(); break
      case 'Escape': if (!highlight()) return; break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
    setHighlight(event.key !== 'Escape')
  }
  return <section class="obs-chart" aria-label={caption(props.lang, props.title)}>
    <div class="obs-chart-title"><h4>{caption(props.lang, props.title)}</h4>{props.action}</div>
    <div ref={host} class="obs-chart-plot" role={current() ? 'slider' : undefined} tabIndex={current() ? 0 : undefined}
      aria-label={current() ? caption(props.lang, props.title) : undefined} aria-describedby={current() ? id : undefined}
      aria-valuemin={current() ? 1 : undefined} aria-valuemax={points().length || undefined}
      aria-valuenow={current() ? position() + 1 : undefined} aria-valuetext={current()?.text}
      onPointerMove={inspect} onPointerDown={inspect} onPointerLeave={() => setHighlight(false)}
      onFocus={() => setHighlight(true)} onBlur={() => setHighlight(false)} onKeyDown={navigate}>
      <Show when={!props.empty} fallback={<p class="obs-chart-empty">{caption(props.lang, props.empty ?? '')}</p>}>
        <svg width="100%" height={geometry().height} viewBox={`0 0 ${width()} ${geometry().height}`} aria-hidden="true">
          {props.children(geometry())}
          <Show when={highlight() && current()}>{point => point().y === undefined
            ? <line x1={point().x} x2={point().x} y1={geometry().top} y2={geometry().bottom} stroke="currentColor" stroke-dasharray="2 2" />
            : <rect x={point().x} y={(point().y ?? 0) - 10} width={Math.max(2, (point().end ?? point().x) - point().x)} height={20} fill="none" stroke="currentColor" />
          }</Show>
        </svg>
        <Show when={highlight() && current()}>{point =>
          <div class="obs-chart-tip" aria-hidden="true" style={{
            [point().x < width() / 2 ? 'right' : 'left']: '0',
            [(point().y ?? Infinity) < geometry().height / 2 ? 'bottom' : 'top']: '0',
          }}>{point().text}</div>
        }</Show>
      </Show>
    </div>
    <Show when={props.legend?.length}><div class="obs-chart-legend"><For each={props.legend}>{item => <span><span class="obs-chart-swatch" style={{ 'background-color': item.color }} aria-hidden="true" />{caption(props.lang, item.label)}</span>}</For></div></Show>
    <Show when={!props.empty}>
      <details class="obs-chart-caption">
        <summary>{props.caption ?? caption(props.lang, 'How to read this chart')}</summary>
        <p id={id}>{caption(props.lang, props.description)} {caption(props.lang, 'Hover to inspect values, or focus the chart and use the arrow keys.')}</p>
      </details>
    </Show>
  </section>
}

function Axes(props: { lang?: Language; g: Geometry; axis: Model['axis']; maximum: number; unit: string }) {
  const g = () => props.g
  return <g>
    <For each={[0, props.maximum / 2, props.maximum]}>{tick => <g><line x1={g().left} x2={g().right} y1={g().y(tick, props.maximum)} y2={g().y(tick, props.maximum)} class="obs-chart-grid" /><text x={g().left - 6} y={g().y(tick, props.maximum) + 4} text-anchor="end">{axisNumber(tick)}</text></g>}</For>
    <text x={g().left} y={11}>{caption(props.lang, props.unit)}</text><text x={g().left} y={g().height - 8} text-anchor="start">{props.axis.start}</text><Show when={props.axis.end !== props.axis.start}><text x={g().right} y={g().height - 8} text-anchor="end">{props.axis.end}</text></Show><text x={(g().left + g().right) / 2} y={g().height - 8} text-anchor="middle">{caption(props.lang, 'Work step')}</text>
  </g>
}
const marker = (x: number, y: number) => `M${x - 3},${y - 3}l6,6m0,-6l-6,6`
const barWidth = (g: Geometry, count: number) => Math.max(1, Math.min(28, (g.right - g.left) / Math.max(1, count) * 0.72))

function Tokens(props: { lang?: Language; model: Model }) {
  const bins = () => props.model.tokens.bins
  const maximum = () => Math.max(1, props.model.tokens.max ?? 0)
  const partial = () => bins().some(bin => bin.samples > 0 && (bin.unknown > 0 || bin.total === null))
  return <Frame lang={props.lang} title="Tokens per step" axis={props.model.axis}
    points={g => bins().filter(bin => bin.samples).map(bin => ({
      x: g.x((bin.start + bin.end) / 2),
      text: [range(bin, props.lang), ...channels.map(channel => `${caption(props.lang, channelNames[channel])} · ${number(bin[channel])}`),
        bin.total === null ? (props.lang === 'zh-CN' ? '已记录小计 · ' : 'Recorded subtotal · ') + number(bin.knownTotal)
          : props.lang === 'zh-CN' ? `总计 · ${number(bin.total)} 令牌` : `Total · ${number(bin.total)} tokens`,
        ...(bin.unknown ? [props.lang === 'zh-CN' ? `${bin.unknown} 个样本缺少部分数据` : `Missing components in ${bin.unknown} samples`] : [])].join('\n'),
    }))}
    description={props.lang === 'zh-CN' ? '每根柱显示区间内已记录的最大令牌用量。推理令牌请查看上下文。' + (partial() ? '× 表示部分或全部用量缺失。' : '')
      : `Each bar shows the largest recorded token sample in its step range. See Context for reasoning tokens.${partial() ? ' × marks partial or missing usage. Only recorded counts are shown.' : ''}`}
    legend={[...channels.map(channel => ({ label: channelNames[channel], color: colors[channel] })),
      ...(partial() ? [{ label: '× Missing / partial', color: colors.unknown }] : [])]}
    empty={props.model.tokens.max === null ? 'Token usage was not recorded.' : undefined}>{g => <>
    <Axes lang={props.lang} g={g} axis={props.model.axis} maximum={maximum()} unit="tokens" />
    <For each={bins()}>{bin => {
      if (!bin.samples) return
      const x = () => g.x((bin.start + bin.end) / 2), width = () => barWidth(g, bins().length)
      let sum = 0
      const stack = channels.flatMap(channel => {
        const value = bin[channel]
        if (value === null) return []
        const start = sum
        sum += value
        return [{ channel, value, start }]
      })
      return <g>
        <For each={stack}>{part => <rect x={x() - width() / 2} width={width()}
          y={g.y(part.start + part.value, maximum())} fill={colors[part.channel]}
          height={Math.max(0, g.y(part.start, maximum()) - g.y(part.start + part.value, maximum()))} />}</For>
        <Show when={bin.total === 0}><circle cx={x()} cy={g.bottom} r={2} fill={colors.fresh} /></Show>
        <Show when={bin.total === null || bin.unknown > 0}>
          <path d={marker(x(), bin.knownTotal === null ? g.bottom - 4 : g.y(bin.knownTotal, maximum()) - 5)}
            stroke={colors.unknown} stroke-width={1.4} fill="none" />
        </Show>
      </g>
    }}</For>
  </>}</Frame>
}

function Durations(props: { lang?: Language; model: Model }) {
  const bins = () => props.model.durations.bins, maximum = () => Math.max(0.001, props.model.durations.max ?? 0)
  return <Frame lang={props.lang} title="Step time" axis={props.model.axis}
    points={g => bins().filter(bin => bin.samples).map(bin => ({
      x: g.x((bin.start + bin.end) / 2),
      text: props.lang === 'zh-CN'
        ? `${range(bin, props.lang)} · ${number(bin.seconds)} 秒${bin.outlier ? ` · 异常步骤 ${bin.outliers.join(', ')}` : ''}${bin.unknown ? ` · ${bin.unknown} 个样本缺少耗时` : ''}`
        : `${range(bin, props.lang)} · ${number(bin.seconds)} seconds${bin.outlier ? ` · outlier steps ${bin.outliers.join(', ')}` : ''}${bin.unknown ? ` · ${bin.unknown} unknown timing samples` : ''}`,
    }))}
    description="Each bar shows the slowest measured step in its range. Recorded subagent waits are excluded when available. Timeline shows the full duration."
    legend={[{ label: 'Step time', color: colors.fresh },
      ...(bins().some(bin => bin.outlier) ? [{ label: '△ Outlier in range', color: colors.cache_write }] : []),
      ...(bins().some(bin => bin.unknown) ? [{ label: '× Unknown', color: colors.unknown }] : [])]}
    empty={props.model.durations.max === null ? 'Step timing was not recorded.' : undefined}>{g => <>
    <Axes lang={props.lang} g={g} axis={props.model.axis} maximum={maximum()} unit="seconds" />
    <For each={bins()}>{bin => {
      if (!bin.samples) return
      const x = () => g.x((bin.start + bin.end) / 2), width = () => barWidth(g, bins().length)
      const top = () => g.y(bin.seconds ?? 0, maximum())
      return <g>
        <Show when={bin.seconds !== null}>
          <rect x={x() - width() / 2} y={top()} width={width()} height={Math.max(0, g.bottom - top())}
            fill={bin.outlier ? colors.cache_write : colors.fresh} />
          <Show when={bin.seconds === 0}><circle cx={x()} cy={g.bottom} r={2} fill={colors.fresh} /></Show>
          <Show when={bin.outlier}><path d={`M${x()},${top() - 7}l-3,5h6z`} fill={colors.cache_write} /></Show>
        </Show>
        <Show when={bin.unknown > 0}><path d={marker(x(), g.bottom - 4)} stroke={colors.unknown} stroke-width={1.4} fill="none" /></Show>
      </g>
    }}</For>
  </>}</Frame>
}

function Context(props: { lang?: Language; model: Model }) {
  const bins = () => props.model.context.bins, maximum = () => Math.max(100, props.model.context.max ?? 0)
  const path = (g: Geometry) => {
    let drawing = false
    return bins().map(bin => {
      // Context is measured on model calls. Skip intervening prompts and
      // unsampled work steps, but break the line at explicit unknowns.
      if (!bin.samples) return ''
      if (bin.percent === null || bin.step === null) { drawing = false; return '' }
      if (bin.unknown) drawing = false
      const command = drawing ? 'L' : 'M'
      drawing = true
      return `${command}${g.x(bin.step)},${g.y(bin.percent, maximum())}`
    }).join(' ')
  }
  const source = () => props.model.context.windowSource === 'default' ? 'assumed' : safeText(props.model.context.windowSource)
  return <Frame lang={props.lang} title="Context occupancy" axis={props.model.axis}
    points={g => bins().filter(bin => bin.samples || bin.compactions.length).map(bin => ({
      x: g.x(bin.step ?? (bin.start + bin.end) / 2),
      text: [range(bin, props.lang), ...(bin.samples ? [`${caption(props.lang, 'Context')} · ${bin.percent === null ? '—' : rounded.format(bin.percent) + '%'}`] : []),
        ...(bin.min !== null && bin.max !== null && bin.min !== bin.max ? [`${caption(props.lang, 'Range')} · ${rounded.format(bin.min)}–${rounded.format(bin.max)}%`] : []),
        ...(bin.unknown ? [`${caption(props.lang, 'Unknown samples')} · ${bin.unknown}`] : []),
        ...bin.compactions.map(step => props.lang === 'zh-CN' ? `步骤 ${step} 发生压缩` : `Compaction at step ${step}`)].join('\n'),
    }))}
    caption={`${caption(props.lang, 'Window')} · ${compact(props.model.context.window)} ${props.lang === 'zh-CN' ? '令牌' : 'tokens'} (${caption(props.lang, source())})`}
    description={props.lang === 'zh-CN'
      ? `上下文窗口为 ${number(props.model.context.window)} 个令牌。每段显示最后一次采样值及极值。折线跳过用户输入，遇到未知值时断开。${props.model.context.windowNote ? ' ' + safeText(props.model.context.windowNote) : ''}`
      : `Context used out of ${number(props.model.context.window)} tokens. Each range shows its last sample and its minimum and maximum. Lines connect recorded samples across prompts and stop at unknown measurements.${props.model.context.windowNote ? ' ' + safeText(props.model.context.windowNote) : ''}`}
    legend={[{ label: 'Occupancy', color: colors.context },
      ...(bins().some(bin => bin.compactions.length) ? [{ label: 'Compaction', color: colors.cache_write }] : []),
      ...(bins().some(bin => bin.unknown) ? [{ label: '× Unknown', color: colors.unknown }] : [])]}
    empty={props.model.context.max === null ? 'Context occupancy or its window was not recorded.' : undefined}>{g => <>
    <Axes lang={props.lang} g={g} axis={props.model.axis} maximum={maximum()} unit="% of window" />
    <For each={bins()}>{bin => {
      if (!bin.samples && !bin.compactions.length) return
      const x = g.x(bin.step ?? (bin.start + bin.end) / 2)
      return <g>
        <For each={bin.compactions}>{step => <line x1={g.x(step)} x2={g.x(step)} y1={g.top} y2={g.bottom} stroke={colors.cache_write} stroke-width={1} stroke-dasharray="3 3" />}</For>
        <Show when={bin.min !== null && bin.max !== null}>
          <line x1={x} x2={x} y1={g.y(bin.min ?? 0, maximum())} y2={g.y(bin.max ?? 0, maximum())} stroke={colors.context} stroke-width={2} />
        </Show>
        <Show when={bin.percent !== null && bin.step !== null}>
          <circle cx={x} cy={g.y(bin.percent ?? 0, maximum())} r={2} fill={colors.context} />
        </Show>
        <Show when={bin.samples > 0 && (bin.percent === null || bin.unknown > 0)}>
          <path d={marker(x, g.bottom - 4)} stroke={colors.unknown} stroke-width={1.4} fill="none" />
        </Show>
      </g>
    }}</For>
    <path d={path(g)} fill="none" stroke={colors.context} stroke-width={2} />
  </>}</Frame>
}

function Tools(props: { lang?: Language; model: Model; actions?(command: string): void }) {
  const rows = () => props.model.tools
  const scale = (g: Geometry) => (g.width - 46 - labelWidth(g)) / Math.max(1, props.model.toolMax ?? 0)
  const unknown = (row: Model['tools'][number]) => row.unknown === null || row.errors === null || row.unknown > 0
  return <Frame lang={props.lang} title="Tool calls" height={Math.max(100, rows().length * 28 + 22)}
    action={props.actions && rows().length > 0 && <button type="button" class="obs-button" aria-label={caption(props.lang, 'Full ranking') + ' · /obs view tool_usage'}
      onClick={() => props.actions?.('view tool_usage')}>{caption(props.lang, 'Full ranking')}</button>}
    description="Up to eight tools ranked by call count. Each bar includes every recorded call."
    points={g => rows().map((row, i) => ({
      x: labelWidth(g), end: labelWidth(g) + row.calls * scale(g), y: 19 + i * 28,
      text: [safeText(row.name) + ' · ' + number(row.calls) + (props.lang === 'zh-CN' ? ' 次调用' : row.calls === 1 ? ' call' : ' calls'),
        caption(props.lang, 'Failures') + ' · ' + number(row.errors),
        ...(unknown(row) ? [caption(props.lang, 'Unknown outcomes') + ' · ' + number(row.errors === null ? null : row.unknown)] : [])].join('\n'),
    }))}
    legend={[{ label: 'Success', color: 'var(--obs-success)' },
      ...(rows().some(row => row.errors) ? [{ label: 'Observed failures', color: 'var(--obs-danger)' }] : []),
      ...(rows().some(unknown) ? [{ label: 'Unknown outcomes', color: colors.unknown }] : [])]}
    empty={!rows().length ? 'No tool calls recorded.' : undefined}>{g => <For each={rows()}>{(row, index) => {
    const left = labelWidth(g), unit = scale(g), top = 12 + index() * 28
    const failed = Math.min(row.calls, row.errors ?? 0)
    // Missing counts do not imply success. Retain any explicitly observed failures.
    const other = row.calls - failed
    const missing = row.errors === null || row.unknown === null ? other : Math.min(other, row.unknown)
    const success = other - missing
    return <g>
      <text x={left - 7} y={top + 11} text-anchor="end">{rowLabel(row.name, left)}</text>
      <Show when={success}><rect x={left} y={top} width={success * unit} height={14} fill="var(--obs-success)" /></Show>
      <Show when={failed}><rect x={left + success * unit} y={top} width={failed * unit} height={14} fill="var(--obs-danger)" /></Show>
      <Show when={missing}><rect x={left + (success + failed) * unit} y={top} width={missing * unit} height={14} fill={colors.unknown} /></Show>
      <text x={g.width - 39} y={top + 11}>{compact(row.calls)}{unknown(row) ? ' —' : ''}</text>
    </g>
  }}</For>}</Frame>
}

function Agents(props: { lang?: Language; model: Model; actions?(command: string): void }) {
  const rows = createMemo(() => props.model.agents.map(row => ({
    label: safeText(row.label),
    activity: row.omittedSegments === 0 ? row.segments.map(segment => ({ ...segment, count: null })) :
      row.bins.flatMap((count, i) => {
        const { start, end } = props.model.tokens.bins[i]!
        return count ? [{ start, end, count }] : []
      }),
  })))
  const x = (g: Geometry, step: number) => {
    const { start, end } = props.model.axis
    return labelWidth(g) + (step - start) / (end - start + 1) * (g.right - labelWidth(g))
  }
  return <Frame lang={props.lang} title="Agent activity" axis={props.model.axis} height={Math.max(100, rows().length * 28 + 36)}
    action={props.actions && <button type="button" class="obs-button" aria-label={caption(props.lang, 'Full activity') + ' · /obs view agent_swimlane'}
      onClick={() => props.actions?.('view agent_swimlane')}>{caption(props.lang, 'Full activity')}</button>}
    caption={props.model.omittedLanes ? props.model.omittedLanes + (props.lang === 'zh-CN' ? ' 个智能体可在全部活动中查看' : ' more in the full activity view') : undefined}
    description="Bars mark steps with recorded agent activity. Gaps can include user messages. Dense ranges group several steps."
    points={g => rows().flatMap((row, i) => row.activity.map(segment => ({
      x: x(g, segment.start), end: x(g, segment.end + 1), y: i * 28 + 17,
      text: `${row.label} · ${range({ ...segment, step: null }, props.lang)}${segment.count === null ? '' : props.lang === 'zh-CN' ? ` · ${segment.count} 个活动步骤` : ` · ${segment.count} recorded work steps`}`,
    })))}
    empty={!rows().length ? 'No agent activity recorded.' : undefined}>{g => <>
      <For each={rows()}>{(row, index) => <g>
        <text x={labelWidth(g) - 7} y={index() * 28 + 21} text-anchor="end">{rowLabel(row.label, labelWidth(g))}</text>
        <line x1={labelWidth(g)} x2={g.right} y1={index() * 28 + 17} y2={index() * 28 + 17} class="obs-chart-grid" />
        <For each={row.activity}>{segment => <rect x={x(g, segment.start)} y={index() * 28 + 11}
          width={Math.max(1, x(g, segment.end + 1) - x(g, segment.start))} height={12} rx={2} fill={laneColors[index()]} />}</For>
      </g>}</For>
      <text x={labelWidth(g)} y={g.height - 5}>{props.model.axis.start}</text>
      <text x={g.right} y={g.height - 5} text-anchor="end">{props.model.axis.end}</text>
      <text x={(labelWidth(g) + g.right) / 2} y={g.height - 5} text-anchor="middle">{caption(props.lang, 'Work step')}</text>
    </>}</Frame>
}

export function DesktopCharts(props: { lang?: Language; snapshot: Snapshot; tab: number; actions?(command: string): void }) {
  const model = createMemo(() => charts(props.snapshot, 64))
  return <>
    <div class="obs-charts">
      <Show when={props.tab === 0}><Tokens lang={props.lang} model={model()} /><Durations lang={props.lang} model={model()} /></Show>
      <Show when={props.tab === 0 || props.tab === 5}><Context lang={props.lang} model={model()} /></Show>
      <Show when={props.tab === 1}><Tools lang={props.lang} model={model()} actions={props.actions} /></Show>
      <Show when={props.tab === 4}><Agents lang={props.lang} model={model()} actions={props.actions} /></Show>
    </div>
    <Show when={props.tab === 0 && latestPhaseLabel(props.snapshot, props.lang)}>{label =>
      <p class="obs-line obs-tone-agent">{label()}</p>
    }</Show>
  </>
}
