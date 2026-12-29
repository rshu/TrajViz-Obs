import type { BorderCharacters, RGBA } from '@opentui/core'
import { createMemo, Show, type JSX } from 'solid-js'
import { sectionRuleParts } from './shared/tui-widgets.js'

/** Keep the section and verdict legible without painting an entire row in
 * an alert color. sectionRule owns clipping and the small-terminal fallback. */
export function SectionBand(props: {
  title: string
  width: number
  ascii?: boolean
  text: string | RGBA
  muted: string | RGBA
  badge?: string
  badgeColor?: string | RGBA
}) {
  const parts = createMemo(() => sectionRuleParts(props.title, props.width, props.badge, props.ascii))
  return <text fg={props.muted} wrapMode="none" truncate flexShrink={0}>
    {parts().head}<span style={{ fg: props.text }}><b>{parts().label}</b></span>{parts().gap}
    <span style={{ fg: props.badgeColor ?? props.muted }}>{parts().badge}</span>{parts().tail}
  </text>
}

export const ASCII_BORDER_CHARS: BorderCharacters = {
  topLeft: '+',
  topRight: '+',
  bottomLeft: '+',
  bottomRight: '+',
  horizontal: '-',
  vertical: '|',
  topT: '+',
  bottomT: '+',
  leftT: '+',
  rightT: '+',
  cross: '+',
}

/**
 * OpenTUI's BoxRenderable setters for `borderStyle` and `borderColor` call
 * `initializeBorder()` unconditionally, forcing a 4-sided border even when
 * `border={false}`. Mount distinct bordered vs plain boxes so narrow or compact
 * states never draw phantom borders and `TERM=dumb` uses pure ASCII borders.
 */
export function FrameBox(props: {
  mode: 'rounded' | 'left' | 'none'
  color?: string | RGBA
  title?: string
  titleColor?: string | RGBA
  ascii?: boolean
  paddingX?: number
  padding?: number
  gap?: number
  flexShrink?: number
  children: JSX.Element
}) {
  return <Show when={props.mode !== 'none'} fallback={
    <box flexDirection="column" flexShrink={props.flexShrink ?? 0} gap={props.gap} padding={props.padding} paddingX={props.paddingX}>
      {props.children}
    </box>
  }>
    <Show when={props.mode === 'rounded'} fallback={
      <box flexDirection="column" flexShrink={props.flexShrink ?? 0} gap={props.gap} padding={props.padding}
        border={['left']}
        borderStyle={props.ascii ? 'single' : 'heavy'}
        customBorderChars={props.ascii ? ASCII_BORDER_CHARS : undefined}
        borderColor={props.color}
        paddingLeft={1}>
        {props.children}
      </box>
    }>
      <box flexDirection="column" flexShrink={props.flexShrink ?? 0} gap={props.gap} padding={props.padding}
        border
        borderStyle={props.ascii ? 'single' : 'rounded'}
        customBorderChars={props.ascii ? ASCII_BORDER_CHARS : undefined}
        borderColor={props.color}
        title={props.title}
        titleColor={props.titleColor ?? props.color}
        paddingX={props.paddingX ?? 1}>
        {props.children}
      </box>
    </Show>
  </Show>
}

export function scrollbarOptions(foreground: string | RGBA) {
  return {
    trackOptions: {
      foregroundColor: foreground,
      backgroundColor: 'transparent',
    },
  }
}

export function phaseRatio(text: string | undefined): number | null {
  if (!text) return null
  const match = /\((\d+)\s*\/\s*(\d+)\)/.exec(text) ?? /\bcall\s+(\d+)\s+of\s+(\d+)\b/i.exec(text)
  if (!match) return null
  const done = Number(match[1]), total = Number(match[2])
  return total > 0 && done >= 0 ? Math.min(1, done / total) : null
}
