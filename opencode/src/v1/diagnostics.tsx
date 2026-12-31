import { uiText, type Language } from '../shared/language.js'
import { caption } from '../ui-language.js'
import type { TuiPluginApi } from '@opencode-ai/plugin/tui'
import { createMemo, For, Show } from 'solid-js'
import { agentFailureTone, comparisonTone, failureTone, metricTone, type Tone } from '../presentation.js'
import { statusIcon } from '../shared/display.js'
import { contrastOn, legibleShade } from '../tui-colors.js'
import { FrameBox, SectionBand } from '../tui-frame.js'
import { TerminalActivity, TerminalHealth } from '../tui-health.js'
import { type issueNavigation, terminalHighlight, TerminalIssues, TerminalSteps } from '../tui-issues.js'
import { duration, failures, quantity, safeText, sections, terminalTabs, TABS, type Section } from '../tui-model.js'
import type { EmptySnapshot, Snapshot } from '../types.js'

type Ink = Tone | 'muted'
type Color = ReturnType<typeof palette>
type Navigation = ReturnType<typeof issueNavigation>

export function palette(api: TuiPluginApi) {
  const key = { danger: 'error', agent: 'accent', neutral: 'text', info: 'primary', warning: 'warning', success: 'success', muted: 'textMuted' } as const
  const plain = process.env.NO_COLOR !== undefined || process.env.TERM === 'dumb'
  return (tone: Ink = 'neutral') => {
    const theme = api.theme.current
    if (plain) return theme.text
    const preferred = theme[key[tone]] ?? theme.text
    const contrast = contrastOn(theme.backgroundPanel ?? theme.background)
    if (!contrast || contrast(preferred) >= 4.5) return preferred
    // Unlike 2.x there is no hue ramp. Preserve the original hue as far
    // as possible, then fall back to legible text on custom themes.
    const base = contrast(theme.text) >= 4.5 ? theme.text : contrast('#000') >= 4.5 ? '#000' : '#fff'
    return legibleShade(preferred, base, contrast) ?? base
  }
}

export function DiagnosticTabs(props: { lang?: Language; tab: number; width: number; color: Color; issues?: number; select(index: number): void }) {
  const tabs = createMemo(() => terminalTabs(props.width, props.tab, props.issues, process.env.TERM === 'dumb', props.lang))
  const highlight = createMemo(() => terminalHighlight(props.color('info')))
  return <box flexDirection="row" flexShrink={0} columnGap={tabs().gap}>
    <For each={TABS}>{(_, index) => {
      const active = () => index() === props.tab
      const hasAlert = () => index() === 2 && (props.issues ?? 0) > 0 && !active()
      const text = () => tabs().labels[index()]
      return <text fg={active() ? highlight().fg : props.color(hasAlert() ? 'warning' : 'muted')}
        bg={active() ? highlight().bg : undefined} onMouseDown={() => props.select(index())}>
        <Show when={active()} fallback={text()}><b>{text()}</b></Show>
      </text>
    }}</For>
  </box>
}

function marked(value: string, tone: Ink) {
  const icon = statusIcon(tone)
  return icon && !value.startsWith(icon + ' ') ? icon + ' ' + value : value
}

function Agents(props: { lang?: Language; snapshot: Snapshot; color: Color; width: number; nav: Navigation }) {
  const ascii = process.env.TERM === 'dumb'
  const firstSpawn = () => props.snapshot.agents.find(a => typeof a.spawned_by_step === 'number' && Number.isSafeInteger(a.spawned_by_step) && a.spawned_by_step >= 0)
  return <box flexDirection="column" flexShrink={0} gap={1}>
    <For each={props.snapshot.agents}>{agent => {
      const count = agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors
      const showFail = count !== 0 || !!agent.unknown_outcomes
      return <FrameBox mode={props.width >= 32 ? 'left' : 'none'} color={props.color('agent')} ascii={ascii}>
        <text fg={props.color('agent')}><b>{safeText(agent.label + (agent.type ? ' (' + agent.type + ')' : ''))}</b></text>
        <Show when={typeof agent.spawned_by_step === 'number' && Number.isSafeInteger(agent.spawned_by_step) && agent.spawned_by_step >= 0}>
          <text fg={props.color('info')} onMouseDown={() => props.nav.run('step ' + agent.spawned_by_step)}>
            {`[${agent === firstSpawn() ? 'g ' : ''}${caption(props.lang, 'Spawned at step')} #${agent.spawned_by_step}]`}
          </text>
        </Show>
        <text fg={props.color()} wrapMode="word">
          {uiText(props.lang, [quantity(agent.steps, 'step'), quantity(agent.tokens, 'token'), quantity(agent.tool_calls, 'tool')].join(' · '))}
          <Show when={showFail}>
            {' · '}<span style={{ fg: props.color(agentFailureTone(agent)) }}>{marked(failures(count, agent.unknown_outcomes, props.lang), agentFailureTone(agent))}</span>
          </Show>
          {' · '}{duration(agent.duration_s)}
        </text>
        <Show when={agent.description}>{description => <text fg={props.color('muted')}>{safeText(description())}</text>}</Show>
      </FrameBox>
    }}</For>
  </box>
}

// Use structured facts for verdicts. Tool names and evidence can contain
// arbitrary user text, including strings that look like errors.
function rowTone(snapshot: Snapshot, section: Section, index: number): Ink {
  switch (section.title) {
    case 'Tools': {
      const tool = snapshot.tools.by_tool[index - 1]
      return tool ? failureTone(tool.errors, tool.unknown, tool.calls) : metricTone(snapshot, 'Tools')
    }
    case 'Before and after': return comparisonTone(snapshot.auto_fix_comparison?.status)
    case 'Data quality': case 'Repeated edits': case 'Searches without results':
    case 'Repeated searches': case 'Premature compactions': return 'warning'
    case 'Failures and recovery': case 'Error clusters': case 'Failure chains': return 'danger'
    case 'Hotspots': case 'Token use': return 'info'
    case 'Context': return index === 0 || index === section.lines.length - 1 ? metricTone(snapshot, 'Context') : 'neutral'
    case 'Notes': case 'Unavailable': return 'muted'
    default: {
      if (!section.title.startsWith('Trends')) return 'neutral'
      const tones: Ink[] = ['info', 'agent', metricTone(snapshot, 'Context')]
      return tones[index] ?? 'neutral'
    }
  }
}

export function Diagnostics(props: { lang?: Language; snapshot: Snapshot | EmptySnapshot; tab: number; summary: boolean; width: number; rows: number; color: Color; nav: Navigation }) {
  const facts = () => props.snapshot.empty ? undefined : props.snapshot
  return <For each={sections(props.snapshot, props.tab, props.width, props.summary && props.tab === 0 ? 'summary' : 'text', props.nav.errorsOnly(), props.lang, process.env.TERM === 'dumb')}>{section => {
    const snap = facts()
    const issues = !!snap?.issues.length && ['Top issues', 'Issues'].includes(section.title)
    const body = () => {
      if (section.stepAt || section.citations?.length) return <TerminalSteps lang={props.lang} nav={props.nav} section={section} width={props.width} ascii={process.env.TERM === 'dumb'} color={props.color} />
      if (issues) return <TerminalIssues lang={props.lang} nav={props.nav} overview={props.tab === 0} roomy={props.rows >= 16} total={snap?.counts.issues} width={props.width} ascii={process.env.TERM === 'dumb'} color={props.color} spaced />
      if (snap && section.title === 'Health') return <TerminalHealth lang={props.lang} snapshot={snap} summary={props.summary} color={props.color} width={props.width} ascii={process.env.TERM === 'dumb'} />
      if (snap?.agents.length && section.title === 'Agents') return <Agents lang={props.lang} snapshot={snap} color={props.color} width={props.width} nav={props.nav} />
      return <For each={section.lines}>{(line, index) => {
        const tone = (): Ink => snap ? rowTone(snap, section, index()) : 'neutral'
        const label = () => ['Before and after', 'Data quality', 'Notes'].includes(section.title)
          ? line : marked(line, tone())
        return <text fg={props.color(tone())} wrapMode="word">{label()}</text>
      }}</For>
    }
    return <box flexDirection="column" flexShrink={0}>
      <Show when={!issues && section.title !== 'Health' && section.title !== 'Data quality' && section.title !== TABS[props.tab] && section.title !== caption(props.lang, TABS[props.tab]!)}>
        <SectionBand title={caption(props.lang, section.title)} width={props.width} text={props.color()} muted={props.color('muted')} ascii={process.env.TERM === 'dumb'} />
      </Show>
      {body()}
      <Show when={section.title === 'Health' && props.summary && props.rows >= 14 && snap}>{current =>
        <box marginTop={1} flexShrink={0}>
          <TerminalActivity lang={props.lang} snapshot={current()} width={props.width} rows={props.rows} patterns={props.nav.openPatterns} ascii={process.env.TERM === 'dumb'}
            color={props.color} inspect={step => props.nav.run('step ' + step)} />
        </box>
      }</Show>
      <Show when={section.actions?.length}>
        <box flexDirection="row" columnGap={1} flexWrap="wrap" flexShrink={0}>
          <For each={section.actions}>{action => {
            const key = action.command === 'view data_quality' ? 'q' : action.command === 'view hotspots' ? 'h' : action.command === 'view agent_swimlane' ? 'v' : ''
            return <text fg={props.color('info')} onMouseDown={() => props.nav.run(action.command)}>
              {`[${key ? key + ' ' : ''}${caption(props.lang, action.label)}]`}
            </text>
          }}</For>
        </box>
      </Show>
    </box>
  }}</For>
}
