import type { TuiPluginApi } from '@opencode-ai/plugin/tui'
import { For, Show } from 'solid-js'
import { agentFailureTone, comparisonTone, failureTone, healthRowLabel, healthRowTone, metricTone, type Tone } from '../presentation.js'
import { statusIcon } from '../shared/display.js'
import { lineGaugeParts, sectionRule } from '../shared/tui-widgets.js'
import { contrastOn, legibleShade } from '../tui-colors.js'
import { FrameBox } from '../tui-frame.js'
import { type issueNavigation, TerminalIssues, TerminalSteps } from '../tui-issues.js'
import { duration, failures, metricName, overviewMetrics, quantity, safeText, sections, tabLabel, TABS, type Section } from '../tui-model.js'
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

const shortNames = ['Main', 'Tool', 'Iss', 'Pat', 'Agt', 'Ctx', 'Log']
const initials = ['Ov', 'Tl', 'Is', 'Pt', 'Ag', 'Cx', 'Log']
function label(index: number, width: number, active: boolean) {
  if (width >= 45) return tabLabel(index, width, active)
  const name = width >= 37 ? shortNames[index]! : width >= 29 ? initials[index]! :
    width >= 15 ? shortNames[index]![0] : active ? shortNames[index]! : ''
  return (active ? '▸' : '') + (index + 1) + name
}

export function DiagnosticTabs(props: { tab: number; width: number; color: Color; issues?: number; select(index: number): void }) {
  return <box flexDirection="row" flexShrink={0} columnGap={props.width < 21 ? 0 : 1}>
    <For each={TABS}>{(_, index) => {
      const active = () => index() === props.tab
      const hasAlert = () => index() === 2 && (props.issues ?? 0) > 0 && !active()
      const text = () => {
        const base = label(index(), props.width, active())
        return index() === 2 && (props.issues ?? 0) > 0 && props.width >= 76 ? `${base} (${props.issues})` : base
      }
      return <text fg={props.color(active() ? 'agent' : hasAlert() ? 'warning' : 'muted')} onMouseDown={() => props.select(index())}>
        <Show when={active()} fallback={text()}><b>{text()}</b></Show>
      </text>
    }}</For>
  </box>
}

function marked(value: string, tone: Ink) {
  const icon = statusIcon(tone)
  return icon && !value.startsWith(icon + ' ') ? icon + ' ' + value : value
}

function Health(props: { snapshot: Snapshot; color: Color; width: number }) {
  const ascii = process.env.TERM === 'dumb'
  const ctxPct = () => props.snapshot.context.current_pct
  return <>
    <box flexDirection="row" flexWrap="wrap" columnGap={2}>
      <For each={props.snapshot.health}>{row => {
        const tone = healthRowTone(props.snapshot, row)
        const value = tone === 'neutral' ? '' : safeText(row.label) + ' · '
        return <text fg={props.color(tone === 'neutral' ? 'muted' : tone)}>{metricName(row.metric)} {value}{healthRowLabel(props.snapshot, row)}</text>
      }}</For>
    </box>
    <Show when={typeof ctxPct() === 'number' && Number.isFinite(ctxPct()!) && props.width >= 34}>
      <text wrapMode="none">
        <span style={{ fg: props.color('muted') }}>Context </span>
        <span style={{ fg: props.color(metricTone(props.snapshot, 'Context')) }}>{lineGaugeParts((ctxPct() ?? 0) / 100, Math.min(16, Math.max(8, props.width - 20)), ascii).filled}</span>
        <span style={{ fg: props.color('muted') }}>{lineGaugeParts((ctxPct() ?? 0) / 100, Math.min(16, Math.max(8, props.width - 20)), ascii).unfilled}</span>
        <span style={{ fg: props.color(metricTone(props.snapshot, 'Context')) }}><b>{` ${(ctxPct() ?? 0) > 0 && (ctxPct() ?? 0) < 10 ? (ctxPct() ?? 0).toFixed(1) : Math.round(ctxPct() ?? 0)}%`}</b></span>
      </text>
    </Show>
    <box flexDirection="row" flexWrap="wrap" columnGap={2}>
      <For each={overviewMetrics(props.snapshot)}>{item =>
        <text fg={props.color('muted')}>{item.label} <span style={{ fg: props.color(metricTone(props.snapshot, item.label)) }}><b>{marked(safeText(item.value), metricTone(props.snapshot, item.label))}</b></span></text>}
      </For>
    </box>
  </>
}

function Agents(props: { snapshot: Snapshot; color: Color; width: number; nav: Navigation }) {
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
            {`[${agent === firstSpawn() ? 'g ' : ''}Spawned at step #${agent.spawned_by_step}]`}
          </text>
        </Show>
        <text fg={props.color()} wrapMode="word">
          {quantity(agent.steps, 'step')} · {quantity(agent.tokens, 'token')} · {quantity(agent.tool_calls, 'tool')}
          <Show when={showFail}>
            {' · '}<span style={{ fg: props.color(agentFailureTone(agent)) }}>{marked(failures(count, agent.unknown_outcomes), agentFailureTone(agent))}</span>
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

export function Diagnostics(props: { snapshot: Snapshot | EmptySnapshot; tab: number; width: number; color: Color; nav: Navigation }) {
  const facts = () => props.snapshot.empty ? undefined : props.snapshot
  return <For each={sections(props.snapshot, props.tab, props.width, 'text', props.nav.errorsOnly())}>{section => {
    const snap = facts()
    const issues = !!snap?.issues.length && ['Top issues', 'Issues'].includes(section.title)
    const body = () => {
      if (section.stepAt || section.citations?.length) return <TerminalSteps nav={props.nav} section={section} width={props.width} ascii={process.env.TERM === 'dumb'} color={props.color} />
      if (issues) return <TerminalIssues nav={props.nav} overview={props.tab === 0} total={snap?.counts.issues} width={props.width} ascii={process.env.TERM === 'dumb'} color={props.color} spaced />
      if (snap && section.title === 'Health') return <Health snapshot={snap} color={props.color} width={props.width} />
      if (snap?.agents.length && section.title === 'Agents') return <Agents snapshot={snap} color={props.color} width={props.width} nav={props.nav} />
      return <For each={section.lines}>{(line, index) => {
        const tone = (): Ink => snap ? rowTone(snap, section, index()) : 'neutral'
        const label = () => ['Before and after', 'Data quality', 'Notes'].includes(section.title)
          ? line : marked(line, tone())
        return <text fg={props.color(tone())} wrapMode="word">{label()}</text>
      }}</For>
    }
    return <box flexDirection="column" flexShrink={0}>
      <Show when={!issues && section.title !== 'Data quality' && section.title !== TABS[props.tab]}>
        <text fg={props.color('agent')} wrapMode="none" truncate><b>{props.width >= 28 ? sectionRule(section.title, props.width, '', process.env.TERM === 'dumb') : section.title}</b></text>
      </Show>
      {body()}
      <Show when={section.actions?.length}>
        <box flexDirection="row" columnGap={1} flexWrap="wrap" flexShrink={0}>
          <For each={section.actions}>{action => {
            const key = action.command === 'view data_quality' ? 'q' : action.command === 'view hotspots' ? 'h' : action.command === 'view agent_swimlane' ? 'v' : ''
            return <text fg={props.color('info')} onMouseDown={() => props.nav.run(action.command)}>
              {`[${key ? key + ' ' : ''}${action.label}]`}
            </text>
          }}</For>
        </box>
      </Show>
    </box>
  }}</For>
}
