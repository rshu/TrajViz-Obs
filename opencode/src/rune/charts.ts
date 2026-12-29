import { uiText, type Language } from '../shared/language.js'
import { caption as titleFor } from '../ui-language.js'
import ui from '@opencode/ui'
import { charts, type Charts } from '../charts.js'
import { compact, duration, percent, safeText } from '../tui-model.js'
import type { Snapshot } from '../types.js'

export type ChartKind = 'tokens' | 'durations' | 'context'
export type ChartHover = { kind: ChartKind; index: number }
type Options = {
  lang?: Language
  width: number
  run(command: string): void
  busy: boolean
  hover?: ChartHover
  setHover?(hover?: ChartHover): void
}

const channels = [
  ['fresh', 'Fresh', 'status-info'], ['cache_read', 'Read', 'status-success'],
  ['cache_write', 'Write', 'status-warning'], ['output', 'Output', 'avatar-purple'],
] as const
const toolLegend = [
  ['Succeeded', 'status-success'], ['Failed', 'status-danger'], ['Unknown', 'icon-weak'],
] as const
const height = 72
const DRAG_THRESHOLD = 0.04
const pointerDown = new Map<ChartKind, number>()

const label = (text: string, color: ui.Color = 'text-weak') =>
  ui.text(safeText(text), { size: 12, color, wrap: true, tabular: true })
const panel = (title: string, children: UiNode[]) => ui.col({
  w: 'full', fill: 'surface-1', radius: 8, pad: 10, gap: 7,
}, [ui.text(title, { weight: 'semibold', color: 'text-strong', size: 13 }), ...children])

function hoverReadout(data: Charts, kind: ChartKind, index: number, lang?: Language): string | undefined {
  const sample = data[kind].bins[index]
  if (!sample) return
  const zh = lang === 'zh-CN'
  const where = sample.step != null ? titleFor(lang, 'Step ' + sample.step) : titleFor(lang, 'Steps') + ' ' + sample.start + '–' + sample.end
  if (kind === 'tokens') {
    const bin = data.tokens.bins[index]
    if (!bin) return
    if (bin.knownTotal === null) return where + (zh ? ' · 令牌用量未知' : ' · tokens unmeasured')
    const parts = channels
      .map(([key, title]) => bin[key] ? titleFor(lang, title) + ' ' + compact(bin[key]) : '')
      .filter(Boolean)
    return where + ' · ' + compact(bin.knownTotal) + (zh ? ' 令牌' : ' tok') + (parts.length ? ' (' + parts.join(' · ') + ')' : '')
  }
  if (kind === 'durations') {
    const bin = data.durations.bins[index]
    if (!bin) return
    if (bin.seconds === null) return where + (zh ? ' · 耗时未知' : ' · duration unmeasured')
    return where + ' · ' + duration(bin.seconds) + (bin.outlier ? zh ? ' · 异常值' : ' · outlier' : '')
  }
  const bin = data.context.bins[index]
  if (!bin) return
  const comp = bin.compactions.length ? ' · ' + bin.compactions.length + (zh ? ' 次压缩' : bin.compactions.length === 1 ? ' compaction' : ' compactions') : ''
  if (bin.percent === null) return where + (zh ? ' · 占用未知' : ' · unmeasured') + comp
  return where + ' · ' + (zh ? '上下文 ' + percent(bin.percent) : percent(bin.percent) + ' context') + comp
}

function trend(data: Charts, kind: ChartKind, opts: Options) {
  const { bins, max } = data[kind]
  const name = titleFor(opts.lang, kind === 'tokens' ? 'Tokens per step' : kind === 'durations' ? 'Step time' : 'Context occupancy')
  const children: UiNode[] = []
  if (max === null) {
    children.push(label(titleFor(opts.lang, kind === 'context' && !data.context.window ? 'Window size unknown.' : 'No measured samples.')))
  } else {
    const width = Math.max(120, opts.width - 20)
    const stride = width / bins.length
    const x = (i: number) => (i + 0.5) * stride
    const ceiling = kind === 'context' ? Math.max(100, max) : max || 1
    const y = (value: number) => height - 3 - (height - 6) * value / ceiling
    const shapes: CanvasOp[] = [0, ceiling / 2, ceiling].map(v => ({
      kind: 'line', from: [0, y(v)], to: [width, y(v)], color: 'border-weak', width: 1,
    }))
    function bar(i: number, value: number, fill: ui.Color, offset = 0) {
      const size = Math.min(28, stride * 0.8)
      if (value > 0) shapes.push({ kind: 'rect', rect: [x(i) - size / 2, y(offset + value), size, y(offset) - y(offset + value)], fill })
    }
    if (kind === 'tokens') {
      data.tokens.bins.forEach((bin, i) => {
        let offset = 0
        for (const [key, , fill] of channels) {
          const value = bin[key] ?? 0
          bar(i, value, fill, offset)
          offset += value
        }
      })
    } else if (kind === 'durations') {
      data.durations.bins.forEach((bin, i) => bar(i, bin.seconds ?? 0, bin.outlier ? 'status-warning' : 'status-info'))
    } else {
      // Empty prompt bins don't break the curve. Unknown observations do.
      let last: number[] | undefined
      data.context.bins.forEach((bin, i) => {
        if (bin.compactions.length) shapes.push({ kind: 'line', from: [x(i), 3], to: [x(i), height - 3],
          width: 1, dash: [3, 3], color: 'status-warning' })
        if (!bin.samples) return
        if (bin.unknown) last = undefined
        if (bin.percent === null) return
        const point = [x(i), y(bin.percent)]
        if (last) shapes.push({ kind: 'line', from: last, to: point, width: 2, color: 'status-info' })
        if (bin.min !== null && bin.max !== null && bin.max > bin.min) {
          shapes.push({ kind: 'line', from: [x(i), y(bin.min)], to: [x(i), y(bin.max)], width: 1, color: 'status-info' })
        }
        shapes.push({ kind: 'circle', center: point, radius: bin.compactions.length ? 3.5 : 2,
          fill: bin.compactions.length ? 'status-warning' : 'status-info' })
        last = point
      })
    }
    const hoverIndex = opts.hover?.kind === kind && opts.hover.index >= 0 && opts.hover.index < bins.length
      ? opts.hover.index : undefined
    if (hoverIndex !== undefined) {
      shapes.push({ kind: 'line', from: [x(hoverIndex), 2], to: [x(hoverIndex), height - 2],
        width: 1, dash: [2, 2], color: 'text-interactive' })
    }
    const peak = kind === 'tokens' ? compact(max) : kind === 'durations' ? duration(max) : percent(max)
    const ceilingText = kind === 'tokens' ? compact(ceiling) : kind === 'durations' ? duration(ceiling) : percent(ceiling)
    const scale = kind === 'context' ? (opts.lang === 'zh-CN' ? ' · 刻度 0–' : ' · Scale 0–') + ceilingText : ''
    const caption = opts.lang === 'zh-CN' ? '峰值 ' + peak + scale + ' · 步骤 0–' + data.axis.end : 'Peak ' + peak + scale + ' · Steps 0–' + data.axis.end
    const activeReadout = hoverIndex !== undefined ? hoverReadout(data, kind, hoverIndex, opts.lang) : undefined
    const binIndex = (nx: number) => Math.max(0, Math.min(bins.length - 1, Math.floor(nx * bins.length)))
    children.push(
      label(activeReadout ?? caption, activeReadout ? 'text-interactive' : 'text-weak'),
      ui.canvas({
        w: 'full', h: height, viewBox: [width, height], shapes, label: name + ' · ' + caption,
        cursor: opts.busy ? 'default' : 'pointer', help: titleFor(opts.lang, 'Click a sample to inspect its step · hover for values'),
        onPointerDown: event => {
          if (event.nx !== undefined) pointerDown.set(kind, event.nx)
        },
        onPointerMove: event => {
          if (!opts.setHover || event.nx === undefined) return
          const idx = binIndex(event.nx)
          if (opts.hover?.kind === kind && opts.hover.index === idx) return
          opts.setHover({ kind, index: idx })
        },
        onPointerUp: event => {
          const down = pointerDown.get(kind)
          pointerDown.delete(kind)
          if (opts.busy || event.nx === undefined) return
          if (down !== undefined && Math.abs(event.nx - down) >= DRAG_THRESHOLD) return
          const step = bins[binIndex(event.nx)]?.step
          if (step != null) opts.run('step ' + step)
        },
        onHover: event => {
          if (event.entered === false) {
            pointerDown.delete(kind)
            if (opts.hover?.kind === kind) opts.setHover?.(undefined)
          }
        },
      }),
      ui.row({ w: 'full', justify: 'between', align: 'center' }, [
        label('0'), label(titleFor(opts.lang, 'Step') + ' 0 → ' + data.axis.end), label(ceilingText),
      ]),
    )
    if (kind === 'tokens') children.push(ui.row({ w: 'full', gap: 8, wrap: true }, channels.map(([, title, color]) =>
      ui.row({ gap: 4, align: 'center' }, [ui.box({ w: 8, h: 8, radius: 2, fill: color }), label(titleFor(opts.lang, title))]))))
    const notes: string[] = ['Click a sample to inspect its step · hover for values']
    if (kind === 'durations' && data.durations.bins.some(b => b.outlier)) notes.push('Amber bars mark outliers.')
    if (kind === 'context' && data.context.bins.some(b => b.compactions.length)) notes.push('Dashed lines mark compactions.')
    if (bins.some(bin => bin.unknown)) notes.push('Some measurements are missing.')
    children.push(label(notes.map(note => titleFor(opts.lang, note)).join(' · ')))
  }
  if (kind === 'context') {
    const context = data.context
    const source = context.windowSource === 'default' ? 'assumed' : context.windowSource
    children.push(label(titleFor(opts.lang, 'Window') + ' ' + compact(context.window) + ' · ' + titleFor(opts.lang, source)))
    if (context.windowNote) children.push(label(context.windowNote))
  }
  return panel(name, children)
}

function tools(data: Charts, opts: Options) {
  const rows: UiNode[] = []
  for (const tool of data.tools) {
    const { calls, errors, unknown } = tool
    const failed = Math.min(calls, errors ?? 0)
    const uncertain = errors === null || unknown === null ? calls - failed : Math.min(calls - failed, unknown)
    const note = [compact(calls) + (calls === 1 ? ' call' : ' calls'), failed && '× ' + failed + ' failed',
      uncertain && '— ' + uncertain + (opts.lang === 'zh-CN' ? ' 未知' : ' unknown')].filter(Boolean).join(' · ')
    const shapes: CanvasOp[] = []
    let x = 0
    for (const [count, fill] of [[calls - failed - uncertain, 'status-success'], [failed, 'status-danger'], [uncertain, 'icon-weak']] as const) {
      const width = 100 * count / (data.toolMax || 1)
      if (count) shapes.push({ kind: 'rect', rect: [x, 0, width, 6], fill })
      x += width
    }
    rows.push(ui.col({ w: 'full', gap: 4 }, [
      ui.row({ justify: 'between', align: 'center', w: 'full', gap: 4, wrap: true }, [
        label(tool.name, 'text-strong'), label(uiText(opts.lang, note), failed ? 'status-danger-strong' : 'text-weak')]),
      ui.canvas({ w: 'full', h: 6, fill: 'surface-3', viewBox: [100, 6], shapes }),
    ]))
  }
  if (data.tools.length) {
    rows.push(ui.row({ w: 'full', gap: 8, wrap: true }, toolLegend.map(([title, color]) =>
      ui.row({ gap: 4, align: 'center' }, [ui.box({ w: 8, h: 8, radius: 2, fill: color }), label(titleFor(opts.lang, title))]))))
  }
  if (!rows.length) rows.push(label(titleFor(opts.lang, 'No tool activity recorded.')))
  rows.push(ui.button({ text: titleFor(opts.lang, 'Full ranking'), size: 'small', disabled: opts.busy, onPress: () => opts.run('view tool_usage') }))
  return panel(titleFor(opts.lang, 'Tool calls') + (data.tools.length ? (opts.lang === 'zh-CN' ? ' · 前 ' : ' · top ') + data.tools.length : ''), rows)
}

function agents(data: Charts, opts: Options) {
  const rows: UiNode[] = []
  const colors: ui.Color[] = ['status-info', 'avatar-purple', 'status-success', 'avatar-orange']
  data.agents.forEach((lane, i) => {
    const fill = colors[i % colors.length]!
    const shapes: CanvasOp[] = lane.segments.map(({ start, end }) => ({
      kind: 'rect', rect: [start, 0, end - start + 1, 9], fill,
    }))
    rows.push(label(lane.label + (lane.omittedSegments ? opts.lang === 'zh-CN' ? ' · 部分记录' : ' · partial' : ''), 'text-strong'),
      ui.canvas({ w: 'full', h: 9, fill: 'surface-3', viewBox: [data.axis.end + 1, 9], shapes }))
  })
  if (data.omittedLanes) rows.push(label(opts.lang === 'zh-CN' ? '另有 ' + data.omittedLanes + ' 个智能体' : data.omittedLanes + ' more agents'))
  if (!rows.length) rows.push(label(titleFor(opts.lang, 'No recorded activity lanes.')))
  rows.push(ui.button({ text: titleFor(opts.lang, 'Full activity'), size: 'small', disabled: opts.busy, onPress: () => opts.run('view agent_swimlane') }))
  return panel((opts.lang === 'zh-CN' ? '活动 · 步骤 0–' : 'Activity · steps 0–') + data.axis.end, rows)
}

export function paneCharts(snap: Snapshot, tab: number, opts: Options): UiNode[] {
  if (![0, 1, 4, 5].includes(tab)) return []
  const data = charts(snap, Math.min(80, Math.max(12, Math.floor((opts.width - 20) / 7))))
  if (tab === 1) return [tools(data, opts)]
  if (tab === 4) return [agents(data, opts)]
  const context = trend(data, 'context', opts)
  return tab === 5 ? [context] : [trend(data, 'tokens', opts), trend(data, 'durations', opts), context]
}
