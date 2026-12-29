import type { Language } from './shared/language.js'
import type { RGBA, TextRenderable } from '@opentui/core'
import { useRenderer } from '@opentui/solid'
import { createMemo, createSignal, onCleanup } from 'solid-js'
import { statusLine } from './tui-model.js'
import type { EmptySnapshot, Snapshot } from './types.js'

/** The host reserves space for its own footer, even in a wide terminal.
 * Measure this slot independently of the compacted text so it can grow again. */
export function StatusFooter(props: {
  lang?: Language
  snapshot?: Snapshot | EmptySnapshot
  saved?: boolean
  progress?: string
  color(tone?: 'warning' | 'danger'): string | RGBA
}) {
  let slot: TextRenderable | undefined
  const [width, resize] = createSignal(80)
  const preferred = createMemo(() => Bun.stringWidth(props.progress || statusLine(props.snapshot, 80, props.saved, props.lang).text))
  const renderer = useRenderer()
  const measure = () => {
    const available = slot?.width
    if (available && available !== width()) resize(available)
  }
  // Native OpenTUI text nodes don't dispatch resize events. Observe layout
  // after host frames, without polling or requesting additional frames.
  renderer.on('frame', measure)
  onCleanup(() => renderer.off('frame', measure))
  const line = createMemo(() => statusLine(props.snapshot, width(), props.saved, props.lang))
  return <text ref={slot} height={1} maxHeight={1} minHeight={1} maxWidth={preferred()} flexBasis={preferred()} flexShrink={1} minWidth={0} truncate wrapMode="none"
    fg={props.color(props.progress ? undefined : line().tone)}>
    {props.progress || line().text}
  </text>
}
