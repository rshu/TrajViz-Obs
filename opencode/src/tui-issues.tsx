import type { RGBA } from '@opentui/core'
import { createMemo, createSignal, For, Show } from 'solid-js'
import type { Tone } from './presentation.js'
import { issueActions, issueDetails, issueSteps, safeText, type Section } from './tui-model.js'
import { autoFixId, issueLabel } from './shared/display.js'
import { patternSections } from './shared/patterns.js'
import { sectionRule } from './shared/tui-widgets.js'
import { FrameBox } from './tui-frame.js'
import type { Issue, Snapshot } from './types.js'

export type IssueCursor = { key: string; step?: number }

/** Both terminals use the same keys, selected step and guarded command builders.
 * Key the cursor to evidence so a watch refresh cannot silently select a different issue by rank. */
export function issueNavigation(input: {
  snapshot(): Snapshot | undefined
  tab(): number
  selectTab(tab: number): void
  run(args: string): void
  canFix?(): boolean
  reviewOnly?(issue: Issue, step?: number): void
  initial?: IssueCursor
  initialCitation?: number
  initialErrorsOnly?: boolean
  resetScroll?(): void
}) {
  const [errorsOnly, setErrorsOnly] = createSignal(!!input.initialErrorsOnly)
  const [selection, select] = createSignal<IssueCursor | undefined>(input.initial)
  const [citation, selectCitation] = createSignal(input.initialCitation)
  const citations = createMemo(() => {
    const snap = input.tab() === 3 ? input.snapshot() : undefined
    return snap ? [...new Set(patternSections(snap).flatMap(s => s.citations ?? []))] : []
  })
  const activeStep = () => citations().find(step => step === citation()) ?? citations()[0]
  const rows = createMemo(() => input.snapshot()?.issues.map((issue, index) => ({
    issue, index, key: JSON.stringify([input.snapshot()?.transcript.session_id, issue.kind, issue.title, issue.steps[0]]),
    steps: issueSteps(issue),
  })) ?? [])
  const current = createMemo(() => {
    const cursor = input.tab() === 2 ? selection() : undefined
    const row = rows().find(item => item.key === cursor?.key) ?? rows()[0]
    if (!row) return
    const step = cursor?.key === row.key && cursor.step !== undefined && row.steps.includes(cursor.step) ? cursor.step : row.steps[0]
    return { ...row, step, actions: issueActions(row.issue, row.index, step, !!input.canFix?.()) }
  })
  const choose = (index: number, step?: number) => {
    const row = rows()[index]
    if (!row) return
    select({ key: row.key, step })
    input.selectTab(2)
  }
  function handle(key: string) {
    const step = activeStep()
    if (step !== undefined) {
      const steps = citations()
      if (key === 'e') input.run('step ' + step)
      else if (key === 'left' || key === 'right') {
        selectCitation(steps[(steps.indexOf(step) + (key === 'left' ? -1 : 1) + steps.length) % steps.length])
      } else return false
      return true
    }
    if (input.tab() === 6 && key === 'e') {
      setErrorsOnly(value => !value)
      input.resetScroll?.()
      return true
    }
    if (input.tab() === 6 && key === 't') { input.run('timeline'); return true }
    const row = current()
    if (!row || ![0, 2].includes(input.tab())) return false
    if (input.tab() === 2 && (key === 'j' || key === 'k')) {
      const count = rows().length
      choose((row.index + count + (key === 'j' ? 1 : -1)) % count)
    } else if (input.tab() === 2 && (key === 'left' || key === 'right') && row.step !== undefined) {
      const count = row.steps.length
      choose(row.index, row.steps[(row.steps.indexOf(row.step) + count + (key === 'right' ? 1 : -1)) % count])
    } else if (key === 'e' && row.actions.evidence) input.run(row.actions.evidence)
    else if (key === 'i') input.run(row.actions.analyze)
    else if (key === 'a' && row.actions.preview) {
      if (input.reviewOnly) input.reviewOnly(row.issue, row.step)
      else input.run(row.actions.preview)
    }
    else return false
    return true
  }
  return { rows, current, choose, handle, run: input.run, selection, errorsOnly, citations, activeStep, manual: !!input.reviewOnly }
}

type TerminalActions = {
  nav: ReturnType<typeof issueNavigation>
  color(tone: Tone | 'muted'): string | RGBA
}

export function TerminalSteps(props: TerminalActions & { section: Section; width?: number; ascii?: boolean }) {
  const isTimeline = () => props.section.title === 'Timeline' || Boolean(props.section.stepTone)
  const lineTone = (line: string): Tone | 'muted' => {
    if (line.startsWith('→ ')) return 'success'
    if (line === 'Earlier findings') return 'warning'
    if (line === 'No recorded errors in these steps.') return 'success'
    if (line.startsWith('── Turn ') || line.startsWith('-- Turn ')) return 'muted'
    if (line.startsWith('  ') || line.includes('/obs view ')) return 'muted'
    if (/^(?:Showing |Only |Errors shown|Recent steps)/.test(line)) return 'muted'
    return 'neutral'
  }
  const formatLine = (line: string): string => {
    const turn = /^── (Turn \d+) ──$/.exec(line)
    if (turn) {
      if ((props.width ?? 0) >= 28) return sectionRule(turn[1]!, props.width!, '', props.ascii)
      return props.ascii ? `-- ${turn[1]} --` : line
    }
    return line
  }
  return <>
    <Show when={isTimeline()}>
      <box flexDirection="row" columnGap={1} flexWrap="wrap" flexShrink={0}>
        <text fg={props.color('info')} onMouseDown={() => props.nav.handle('e')}>{props.nav.errorsOnly() ? '[e Show all]' : '[e Errors only]'}</text>
        <text fg={props.color('info')} onMouseDown={() => props.nav.handle('t')}>[t Full timeline]</text>
      </box>
    </Show>
    <For each={props.section.lines}>{(line, i) => {
      const step = () => props.section.stepAt?.[i()]
      const tone = () => lineTone(line)
      const isTurn = () => line.startsWith('── Turn ')
      return <Show when={step() !== undefined} fallback={
        <text fg={props.color(tone())} wrapMode={isTurn() ? 'none' : 'word'} truncate={isTurn()} marginTop={isTurn() && i() > 0 ? 1 : 0}>
          <Show when={line === 'Earlier findings'} fallback={formatLine(line)}><b>{line}</b></Show>
        </text>
      }>
        <text fg={props.color(props.section.stepTone?.[i()] ?? 'info')} onMouseDown={() => props.nav.run('step ' + step())}>{line}</text>
      </Show>
    }}</For>
    <Show when={props.section.citations?.length}>
      <box flexDirection="row" columnGap={1} flexWrap="wrap" flexShrink={0}>
        <For each={props.section.citations}>{step => {
          const active = () => props.nav.activeStep() === step
          return <text fg={props.color(active() ? 'info' : 'muted')} onMouseDown={() => props.nav.run('step ' + step)}>
            <Show when={active()} fallback={`[Step ${step}]`}><b>{`[e Step ${step}]`}</b><Show when={props.nav.citations().length > 1}><span style={{ fg: props.color('muted') }}> ←→</span></Show></Show>
          </text>
        }}</For>
      </box>
    </Show>
  </>
}

export function TerminalIssues(props: TerminalActions & { overview: boolean; total?: number; spaced?: boolean; width?: number; ascii?: boolean }) {
  const { nav } = props
  const missing = () => (props.total ?? 0) > nav.rows().length
  const indent = () => props.spaced && !props.overview ? 2 : 0
  const framed = () => (props.width ?? 60) >= 44
  const accentLeft = () => !framed() && (props.width ?? 60) >= 24
  const mode = () => framed() ? 'rounded' as const : accentLeft() ? 'left' as const : 'none' as const
  return <Show when={nav.current()}>{row => {
    const tone = () => row().issue.kind === 'error' ? 'danger' as const : 'warning' as const
    const count = () => props.total ?? nav.rows().length
    const blockTitle = () => props.overview
      ? (count() > 1 ? ` Top issue · Issue 1/${count()} ` : ' Top issue ')
      : ` Issue ${row().index + 1}/${count()} `
    const stepWindow = () => {
      const steps = row().steps
      if (steps.length <= 10) return { items: steps, extra: 0 }
      const pos = Math.max(0, steps.indexOf(row().step ?? steps[0]!))
      const start = Math.max(0, Math.min(steps.length - 8, pos - 3))
      return { items: steps.slice(start, start + 8), extra: steps.length - 8 }
    }
    return <box flexDirection="column" flexShrink={0}>
    <FrameBox mode={mode()} color={props.color(tone())} title={framed() ? blockTitle() : undefined} titleColor={props.color(tone())} ascii={props.ascii}>
      <text fg={props.color(tone())} wrapMode="word"
        onMouseDown={() => nav.choose(row().index, row().step)}>
        <b>{row().issue.kind === 'error' ? '× ' : '! '}{row().issue.issue_id === undefined && !autoFixId(row().issue)
          ? (framed() ? safeText(row().issue.title) : `Issue ${row().index + 1}/${count()} · ${safeText(row().issue.title)}`)
          : safeText(issueLabel(row().issue, row().index))}</b>
      </text>
      <Show when={row().issue.suggestion || row().issue.why}>{tip =>
        <text fg={props.color('neutral')} marginLeft={indent()} wrapMode="word">{safeText(tip())}</text>
      }</Show>
      <box flexDirection="row" flexWrap="wrap" columnGap={1} flexShrink={0}>
        <Show when={row().step !== undefined}>
          <text fg={props.color('info')} onMouseDown={() => nav.handle('e')}>{`[e Step ${row().step}]`}</text>
        </Show>
        <text fg={props.color('info')} onMouseDown={() => nav.handle('i')}>[i Ask AI]</text>
        <Show when={row().actions.preview}>
          <text fg={props.color('info')} onMouseDown={() => nav.handle('a')}>{nav.manual ? '[a Review guide]' : '[a Preview fix]'}</text>
        </Show>
        <Show when={props.overview}>
          <text fg={props.color('info')} onMouseDown={() => nav.choose(row().index, row().step)}>[3 Details]</text>
        </Show>
      </box>
      <Show when={!props.overview}>
        <Show when={autoFixId(row().issue) && (nav.manual || !row().actions.preview)}>
          <text fg={props.color('muted')}>{nav.manual
            ? 'OpenCode 1 supports manual review only.'
            : 'Refresh the current session to preview this fix.'}</text>
        </Show>
        <Show when={row().steps.length > 1 || nav.rows().length > 1}>
          <box flexDirection="row" flexWrap="wrap" columnGap={1} flexShrink={0}>
            <Show when={nav.rows().length > 1}><text fg={props.color('muted')}>j/k Issue</text></Show>
            <Show when={row().steps.length > 1}><text fg={props.color('muted')}>←/→ Step</text></Show>
            <For each={row().steps.length > 1 ? stepWindow().items : []}>{step => {
              const selected = () => row().step === step
              return <text fg={props.color(selected() ? 'info' : 'muted')} onMouseDown={() => { nav.choose(row().index, step); nav.run('step ' + step) }}>
                <Show when={selected()} fallback={String(step)}><b>{`[${step}]`}</b></Show>
              </text>
            }}</For>
            <Show when={stepWindow().extra > 0}><text fg={props.color('muted')}>{`+${stepWindow().extra}`}</text></Show>
          </box>
        </Show>
        <Show when={row().issue.evidence}>{line =>
          <text fg={props.color('neutral')} marginLeft={indent()} marginTop={1} wrapMode="word">{safeText(line())}</text>
        }</Show>
        <For each={issueDetails(row().issue)}>{line =>
          <text fg={props.color('muted')} marginLeft={indent()} wrapMode="word">{safeText(line)}</text>
        }</For>
      </Show>
    </FrameBox>
    <Show when={!props.overview}>
      <Show when={nav.rows().length > 1}>
        <text fg={props.color('muted')} marginTop={1} wrapMode="none" truncate>{(props.width ?? 0) >= 28 ? sectionRule('Other issues', props.width!, '', props.ascii) : 'Other issues'}</text>
        <For each={nav.rows().filter(item => item.index !== row().index)}>{item => {
          const itemTone = () => item.issue.kind === 'error' ? 'danger' as const : 'warning' as const
          return <text fg={props.color('info')} marginLeft={indent()} wrapMode="word"
            onMouseDown={() => nav.choose(item.index)}>
            <span style={{ fg: props.color(itemTone()) }}>{props.ascii ? '> ' : '› '}</span>{safeText(issueLabel(item.issue, item.index))}
          </text>
        }}</For>
      </Show>
      <Show when={missing()}><text fg={props.color('info')} onMouseDown={() => nav.run('issues')}>[All issues]</text></Show>
    </Show>
  </box>
  }}</Show>
}
