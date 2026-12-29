import type { RGBA } from '@opentui/core'
import { createMemo, createSignal, For, Show } from 'solid-js'
import type { Tone } from './presentation.js'
import { issueActions, issueDetails, issueSteps, safeText, type Section } from './tui-model.js'
import { autoFixId, issueLabel } from './shared/display.js'
import { patternSections } from './shared/patterns.js'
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

export function TerminalSteps(props: TerminalActions & { section: Section }) {
  return <>
    <Show when={props.section.stepTone}>
      <box flexDirection="row" columnGap={1} flexWrap="wrap" flexShrink={0}>
        <text fg={props.color('info')} onMouseDown={() => props.nav.handle('e')}>{props.nav.errorsOnly() ? '[e Show all]' : '[e Errors only]'}</text>
        <text fg={props.color('info')} onMouseDown={() => props.nav.handle('t')}>[t Full timeline]</text>
      </box>
    </Show>
    <For each={props.section.lines}>{(line, i) => {
      const step = () => props.section.stepAt?.[i()]
      return <Show when={step() !== undefined} fallback={<text fg={props.color('neutral')} wrapMode="word">{line}</text>}>
        <text fg={props.color(props.section.stepTone?.[i()] ?? 'info')} onMouseDown={() => props.nav.run('step ' + step())}>{line}</text>
      </Show>
    }}</For>
    <Show when={props.section.citations?.length}>
      <box flexDirection="row" columnGap={1} flexWrap="wrap" flexShrink={0}>
        <For each={props.section.citations}>{step =>
          <text fg={props.color('info')} onMouseDown={() => props.nav.run('step ' + step)}>
            {props.nav.activeStep() === step ? `[e Step ${step}]${props.nav.citations().length > 1 ? ' ←→' : ''}` : `[Step ${step}]`}
          </text>
        }</For>
      </box>
    </Show>
  </>
}

export function TerminalIssues(props: TerminalActions & { overview: boolean; total?: number; spaced?: boolean }) {
  const { nav } = props
  const missing = () => (props.total ?? 0) > nav.rows().length
  const indent = () => props.spaced && !props.overview ? 2 : 0
  return <Show when={nav.current()}>{row => <box flexDirection="column" flexShrink={0}>
    <text fg={props.color(row().issue.kind === 'error' ? 'danger' : 'warning')} wrapMode="word"
      onMouseDown={() => nav.choose(row().index, row().step)}>
      <b>{row().issue.kind === 'error' ? '× ' : '! '}{row().issue.issue_id === undefined && !autoFixId(row().issue)
        ? `Issue ${row().index + 1}/${props.total ?? nav.rows().length} · ${safeText(row().issue.title)}`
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
          <For each={row().steps.length > 1 ? row().steps : []}>{step =>
            <text fg={props.color('info')} onMouseDown={() => nav.run('step ' + step)}>{row().step === step ? `[${step}]` : String(step)}</text>
          }</For>
        </box>
      </Show>
      <Show when={row().issue.evidence}>{line =>
        <text fg={props.color('neutral')} marginLeft={indent()} marginTop={props.spaced ? 1 : 0} wrapMode="word">{safeText(line())}</text>
      }</Show>
      <For each={issueDetails(row().issue)}>{line =>
        <text fg={props.color('neutral')} marginLeft={indent()} wrapMode="word">{safeText(line)}</text>
      }</For>
      <Show when={nav.rows().length > 1}>
        <text fg={props.color('muted')} marginTop={props.spaced ? 1 : 0}>Other issues</text>
        <For each={nav.rows().filter(item => item.index !== row().index)}>{item =>
          <text fg={props.color('info')} marginLeft={indent()} wrapMode="word"
            onMouseDown={() => nav.choose(item.index)}>{safeText(issueLabel(item.issue, item.index))}</text>
        }</For>
      </Show>
      <Show when={missing()}><text fg={props.color('info')} onMouseDown={() => nav.run('issues')}>[All issues]</text></Show>
    </Show>
  </box>}</Show>
}
