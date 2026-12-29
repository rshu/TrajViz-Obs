import { localizedIssue, type Language } from './shared/language.js'
import { caption } from './ui-language.js'
import type { RGBA } from '@opentui/core'
import { createMemo, createSignal, For, Show } from 'solid-js'
import type { Tone } from './presentation.js'
import { issueActions, issueDetails, issueSteps, safeText, type Section } from './tui-model.js'
import { autoFixId, issueCursorKeys, issueLabel } from './shared/display.js'
import { patternSections } from './shared/patterns.js'
import { clipCells, findingSignal, priorityIndex, sectionRule } from './shared/tui-widgets.js'
import { contrastOn } from './tui-colors.js'
import { FrameBox, SectionBand } from './tui-frame.js'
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
  const rows = createMemo(() => {
    const snap = input.snapshot()
    if (!snap) return []
    const keys = issueCursorKeys(snap.issues)
    return snap.issues.map((issue, index) => ({
      issue, index, key: JSON.stringify([snap.transcript.session_id, keys[index]]), steps: issueSteps(issue),
    }))
  })
  const current = createMemo(() => {
    const cursor = input.tab() === 2 ? selection() : undefined
    const row = (cursor && rows().find(item => item.key === cursor.key))
      ?? rows()[priorityIndex(input.snapshot()?.issues ?? [])]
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
    if (key === '[' || key === ']') key = key === '[' ? 'left' : 'right'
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
      if (count < 2) return false // Leave j/k to the scrollbox on a single long finding.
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
  function reset() {
    select(undefined)
    selectCitation(undefined)
    setErrorsOnly(false)
    input.resetScroll?.()
  }
  return { rows, current, choose, handle, run: input.run, selection, errorsOnly, citation, citations, activeStep, reset,
    canPreview: () => !input.reviewOnly && !!input.canFix?.(),
    openPatterns: () => input.selectTab(3), manual: !!input.reviewOnly }
}

type TerminalActions = {
  lang?: Language
  nav: ReturnType<typeof issueNavigation>
  color(tone: Tone | 'muted'): string | RGBA
}

/** Never invert an unknown terminal background. Keep the key and active
 * pointer visible in monochrome and on transparent themes. */
export function terminalHighlight(accent: string | RGBA) {
  const contrast = process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb' && contrastOn(accent)
  if (!contrast) return { fg: accent, bg: undefined }
  return { fg: contrast('#000') >= contrast('#fff') ? '#000' : '#fff', bg: accent }
}

export function TerminalSteps(props: TerminalActions & { section: Section; width?: number; ascii?: boolean }) {
  const t = (key: string) => caption(props.lang, key)
  const isTimeline = () => props.section.title === 'Timeline' || Boolean(props.section.stepTone)
  const lineTone = (line: string): Tone | 'muted' => {
    if (line.startsWith('→ ')) return 'success'
    if (line === t('Earlier findings')) return 'warning'
    if (line === t('No recorded errors in these steps.')) return 'success'
    if (line.startsWith('── ' + t('Turn') + ' ') || line.startsWith('-- Turn ')) return 'muted'
    if (line.startsWith('  ') || line.includes('/obs view ')) return 'muted'
    if (/^(?:Showing |Only |Errors shown|Recent steps|Errors in recent|\d[\d,]* more earlier|更早还有|仅显示最近)/.test(line)) return 'muted'
    return 'neutral'
  }
  const formatLine = (line: string): string => {
    const turn = /^── ((?:Turn|轮次) \d+) ──$/.exec(line)
    if (turn) {
      if ((props.width ?? 0) >= 28) return sectionRule(turn[1]!, props.width!, '', props.ascii)
      return props.ascii ? `-- ${turn[1]} --` : line
    }
    return line
  }
  return <>
    <Show when={isTimeline()}>
      <box flexDirection="row" columnGap={1} flexWrap="wrap" flexShrink={0}>
        <text fg={props.color('info')} onMouseDown={() => props.nav.handle('e')}>[e {t(props.nav.errorsOnly() ? 'Show all' : 'Errors only')}]</text>
        <text fg={props.color('info')} onMouseDown={() => props.nav.handle('t')}>[t {t('Full timeline')}]</text>
      </box>
    </Show>
    <For each={props.section.lines}>{(line, i) => {
      const step = () => props.section.stepAt?.[i()]
      const tone = () => lineTone(line)
      const isTurn = () => line.startsWith('── ' + t('Turn') + ' ')
      // Split only known step headers; a user preview can contain identifiers too.
      const header = () => isTimeline() ? /^((?:[×—] )?#\d+) /.exec(line)?.[1] : undefined
      const status = () => props.section.stepTone?.[i()]
      const actor = () => props.section.stepUser?.[i()] ? 'agent' : 'neutral'
      return <Show when={step() !== undefined} fallback={
        <text fg={props.color(tone())} wrapMode={isTurn() ? 'none' : 'word'} truncate={isTurn()} marginTop={isTurn() && i() > 0 ? 1 : 0}>
          <Show when={line === t('Earlier findings')} fallback={formatLine(line)}><b>{line}</b></Show>
        </text>
      }>
        <text fg={props.color(status() ?? (header() ? actor() : 'info'))} onMouseDown={() => props.nav.run('step ' + step())}>
          <Show when={header()} fallback={line}>{id => <>
            <span style={{ fg: props.color(status() ?? 'info') }}><b>{id()}</b></span>{line.slice(id().length)}
          </>}</Show>
        </text>
      </Show>
    }}</For>
    <Show when={props.section.citations?.length}>
      <box flexDirection="row" columnGap={1} flexWrap="wrap" flexShrink={0}>
        <For each={props.section.citations}>{step => {
          const active = () => props.nav.activeStep() === step
          return <text fg={props.color(active() ? 'info' : 'muted')} onMouseDown={() => props.nav.run('step ' + step)}>
            <Show when={active()} fallback={`[${t('Step')} ${step}]`}><b>{`[e ${t('Step')} ${step}]`}</b><Show when={props.nav.citations().length > 1}><span style={{ fg: props.color('muted') }}>{props.ascii ? ' <>' : ' ←→'}</span></Show></Show>
          </text>
        }}</For>
      </box>
    </Show>
  </>
}

export function TerminalIssues(props: TerminalActions & { overview: boolean; total?: number; spaced?: boolean; width?: number; ascii?: boolean; roomy?: boolean }) {
  const { nav } = props
  const t = (key: string) => caption(props.lang, key)
  const markText = (mark: string) => mark.endsWith(' Recovery seen') ? mark[0] + ' ' + t('Recovery seen') : mark
  const missing = () => (props.total ?? 0) > nav.rows().length
  const indent = () => props.spaced && !props.overview ? 2 : 0
  const framed = () => (!props.overview || props.roomy) && (props.width ?? 60) >= 44
  const accentLeft = () => !props.overview && !framed() && (props.width ?? 60) >= 24
  const mode = () => framed() ? 'rounded' as const : accentLeft() ? 'left' as const : 'none' as const
  const innerWidth = () => (props.width ?? 60) - (framed() ? 4 : accentLeft() ? 2 : 0)
  return <Show when={nav.current()}>{row => {
    const issue = createMemo(() => localizedIssue(props.lang, row().issue))
    const signal = createMemo(() => findingSignal(issue(), props.ascii, props.lang))
    const tone = (): Tone => {
      const { tone } = signal()
      return tone === 'error' ? 'danger' : tone
    }
    const count = () => props.total ?? nav.rows().length
    const heading = () => props.overview && count() === 1 ? t('Top issue') : `${t('Issue')} ${row().index + 1}/${count()}`
    const highlight = createMemo(() => terminalHighlight(props.color('info')))
    const details = () => '[3 ' + t('Details') + ']'
    const primary = () => row().step === undefined ? details() : `[e ${t('Step')} ${row().step}]`
    const primaryWidth = () => Bun.stringWidth(primary()) + 2
    const ask = () => '[i ' + t('Ask AI') + ']'
    const preview = () => '[a ' + t(nav.manual ? 'Review guide' : 'Preview fix') + ']'
    // The Issues tab is already one key away. Reserve space for the two
    // actions on this finding before adding a redundant Details shortcut.
    const available = () => innerWidth() - primaryWidth()
    const showPreview = () => !!row().actions.preview && (!props.overview || available() >= 1 + Bun.stringWidth(preview()))
    const remaining = () => available() - (showPreview() ? 1 + Bun.stringWidth(preview()) : 0)
    const showAsk = () => !props.overview || remaining() >= 1 + Bun.stringWidth(ask())
    const showDetails = () => props.overview && row().step !== undefined
      && remaining() - (showAsk() ? 1 + Bun.stringWidth(ask()) : 0) >= 1 + Bun.stringWidth(details())
    // A single command or suggestion can span hundreds of lines. Keep the
    // controls reachable and let the Issues tab show the complete evidence.
    const summary = (text: string) => props.overview
      ? clipCells(safeText(text).replace(/\s+/g, ' ').trim(), Math.max(12, innerWidth() * 2 - 3), props.ascii)
      : safeText(text)
    const label = () => issueLabel(issue(), row().index, !props.overview && !nav.manual && !!row().actions.preview)
    // A recovery tag is long. Move it to the frame rather than orphaning
    // the exit code or occurrence count on its own line.
    const badge = () => signal().tone === 'success'
      && Bun.stringWidth(signal().mark + ' ' + label()) > innerWidth()
      && Bun.stringWidth(heading() + signal().mark) + 9 <= innerWidth() ? signal().mark : ''
    const title = () => [heading(), badge()].filter(Boolean).join(' · ')
    const stepWindow = () => {
      const steps = row().steps
      if (steps.length <= 10) return { items: steps, extra: 0 }
      const pos = Math.max(0, steps.indexOf(row().step ?? steps[0]!))
      const start = Math.max(0, Math.min(steps.length - 8, pos - 3))
      return { items: steps.slice(start, start + 8), extra: steps.length - 8 }
    }
    return <box flexDirection="column" flexShrink={0}>
    <Show when={!framed()}>
      <SectionBand title={heading()} width={props.width ?? 60} ascii={props.ascii}
        text={props.color('neutral')} muted={props.color('muted')} badge={badge()} badgeColor={props.color(tone())} />
    </Show>
    <FrameBox mode={mode()} color={props.color(props.overview ? tone() : 'muted')} titleColor={props.color(tone())}
      title={framed() ? ` ${title()} ` : undefined} ascii={props.ascii}>
      <text fg={props.color('neutral')} wrapMode="word"
        onMouseDown={() => nav.choose(row().index, row().step)}>
        <Show when={!badge()}><span style={{ fg: props.color(tone()) }}><b>{signal().mark + ' '}</b></span></Show>
        <b>{summary(label())}</b>
      </text>
      <Show when={props.overview ? signal().tip : issue().suggestion || issue().why}>{tip =>
        <text fg={props.color('neutral')} marginLeft={indent()} wrapMode="word">{summary(tip())}</text>
      }</Show>
      <box flexDirection="row" flexWrap="wrap" columnGap={1} flexShrink={0} marginTop={props.overview && framed() ? 1 : 0}>
        <Show when={props.overview || row().step !== undefined}>
          <text fg={highlight().fg} bg={highlight().bg}
            onMouseDown={() => row().step === undefined ? nav.choose(row().index) : nav.handle('e')}>
            <b>{' ' + primary() + ' '}</b>
          </text>
        </Show>
        <Show when={showAsk()}>
          <text fg={props.color('info')} onMouseDown={() => nav.handle('i')}>{ask()}</text>
        </Show>
        <Show when={showPreview()}>
          <text fg={props.color('info')} onMouseDown={() => nav.handle('a')}>{preview()}</text>
        </Show>
        <Show when={showDetails()}>
          <text fg={props.color('muted')} onMouseDown={() => nav.choose(row().index, row().step)}>{details()}</text>
        </Show>
      </box>
      <Show when={!props.overview}>
        <Show when={autoFixId(row().issue) && (nav.manual || !row().actions.preview)}>
          <text fg={props.color('muted')}>{t(nav.manual
            ? 'OpenCode 1 supports manual review only.'
            : 'Refresh the current session to preview this fix.')}</text>
        </Show>
        <Show when={row().steps.length > 1 || nav.rows().length > 1}>
          <box flexDirection="row" flexWrap="wrap" columnGap={1} flexShrink={0}>
            <Show when={nav.rows().length > 1}><text fg={props.color('muted')}>j/k {t('Issue')}</text></Show>
            <Show when={row().steps.length > 1}><text fg={props.color('muted')}>{props.ascii ? '</> ' : '←/→ '}{t('Step')}</text></Show>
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
        <text fg={props.color('muted')} marginTop={1} wrapMode="none" truncate>{(props.width ?? 0) >= 28 ? sectionRule(t('Other issues'), props.width!, '', props.ascii) : t('Other issues')}</text>
        <For each={nav.rows().filter(item => item.index !== row().index)}>{item => {
          const { mark, tone } = findingSignal(item.issue, props.ascii)
          return <text fg={props.color('info')} marginLeft={indent()} wrapMode="word"
            onMouseDown={() => nav.choose(item.index)}>
            <span style={{ fg: props.color(tone === 'error' ? 'danger' : tone) }}>{markText(mark) + ' '}</span>{safeText(issueLabel(localizedIssue(props.lang, item.issue), item.index, nav.canPreview()))}
          </text>
        }}</For>
      </Show>
      <Show when={missing()}><text fg={props.color('info')} onMouseDown={() => nav.run('issues')}>[{t('All issues')}]</text></Show>
    </Show>
  </box>
  }}</Show>
}
