import { type Language, uiText } from './shared/language.js'
import { caption } from './ui-language.js'
import { For, Show, createEffect, createMemo, createSignal, on } from 'solid-js'
import { comparisonSummary } from './shared/comparison-summary.js'
import { desktopFinding, desktopMetrics, desktopReading } from './gui-diagnostics-model.js'
import { priorityIndex } from './shared/tui-widgets.js'
import { DesktopCharts } from './gui-charts.js'
import { autoFixId, issueCursorKeys, statusIcon, UNKNOWN } from './shared/display.js'
import { agentFailureTone, comparisonTone, fixPreviewRows, healthRowLabel, healthRowTone } from './presentation.js'
import { duration, issueActions, metricName, failures, qualitySummary, quantity, safeText, sections } from './tui-model.js'
import type { EmptySnapshot, Issue, Snapshot } from './types.js'

type Actions = { lang?: Language; actions?(command: string): void; canFix?: boolean }
type OverviewProps = Actions & { snapshot: Snapshot; openIssues(): void }

export const diagnosticsStyles = `
.obs-finding{padding:9px 11px;border-inline-start:3px solid currentColor;border-radius:7px;background:color-mix(in srgb,currentColor 6%,transparent)}
.obs-finding-body{color:var(--text-base)}
.obs-issues .obs-button.obs-open-step{color:var(--obs-info);border-color:currentColor;font-weight:600;background:color-mix(in srgb,currentColor 10%,transparent)}
.obs-issues .obs-button.obs-open-step:hover{background:color-mix(in srgb,currentColor 18%,transparent)}
.obs-ui h3.obs-group{font-size:13px;margin:0 0 6px;font-weight:600;color:var(--text-strong)}
.obs-health{margin:0 0 10px;font-size:12px;overflow-wrap:anywhere}
.obs-health summary{display:list-item;cursor:pointer;line-height:2;list-style-position:inside;font-weight:600}
.obs-health summary:focus-visible{outline:2px solid var(--obs-info);outline-offset:2px}
.obs-health-count{margin-inline-start:10px;display:inline-block}
.obs-health dl{margin:6px 0}.obs-health dt{font-weight:600}.obs-health dd{margin:0 0 6px}
.obs-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin:0 0 12px;font-variant-numeric:tabular-nums}
.obs-card{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;column-gap:5px;padding:6px 9px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:8px;min-width:0}
.obs-card>*{margin:0;max-width:100%}.obs-card .obs-muted{flex-basis:100%}
.obs-value{font-size:16px;font-weight:600;line-height:1.35;overflow-wrap:anywhere}
.obs-ui button.obs-quality{font-size:12px;text-align:left}
@container obs-content (max-width:259px){.obs-grid{grid-template-columns:minmax(0,1fr)}}
@container obs-content (min-width:584px){
  .obs-grid{grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
  .obs-card{padding:8px 10px}.obs-value{font-size:18px}
}
`

export function FixReview(props: { lang?: Language; message: string; cancel(): void; apply(): void }) {
  return <>
    <div class="obs-scroll" tabIndex={0} aria-label={caption(props.lang, 'Proposed change')}>
      <For each={fixPreviewRows(props.message)}>{row =>
        <div class={`obs-line obs-tone-${row.tone}${row.tone === 'success' ? ' obs-diff' : ''}`}>{row.text}</div>
      }</For>
    </div>
    <footer class="obs-footer obs-row">
      <button type="button" class="obs-button" onClick={props.cancel}>{caption(props.lang, 'Cancel')}</button>
      <button type="button" class="obs-button obs-tone-info" onClick={props.apply}>{caption(props.lang, 'Apply fix')}</button>
      <span class="obs-small obs-muted">{caption(props.lang, 'Enter/y apply · Esc/n cancel')}</span>
    </footer>
  </>
}

/** The closed summary reports verdicts only. Native disclosure keeps the
 * evidence reachable by touch and keyboard and preserves focus on refresh. */
function Health(props: { lang?: Language; snapshot: Snapshot }) {
  const checks = createMemo(() => props.snapshot.health.map(row => ({
    row, tone: healthRowTone(props.snapshot, row), verdict: healthRowLabel(props.snapshot, row),
  })))
  const counts = createMemo(() => {
    const count = (tone: string) => checks().filter(check => check.tone === tone).length
    const alerts = count('danger')
    const warnings = count('warning')
    return [
      { tone: 'danger', text: alerts === 1 ? 'needs attention' : 'need attention', count: alerts },
      { tone: 'warning', text: warnings === 1 ? 'warning' : 'warnings', count: warnings },
      { tone: 'success', text: 'good', count: count('success') },
      { tone: 'neutral', text: 'unrated', count: count('neutral') },
    ].filter(item => item.count)
  })
  return <Show when={checks().length > 0}>
    <details class="obs-health">
      <summary>
        <span>{caption(props.lang, 'Health')}</span>
        <For each={counts()}>{item =>
          <span class={`obs-health-count obs-tone-${item.tone}`}>{statusIcon(item.tone) || UNKNOWN} {item.count} {caption(props.lang, item.text)}</span>
        }</For>
      </summary>
      <dl><For each={checks()}>{check =>
        <div>
          <dt class={`obs-tone-${check.tone}`}>
            {caption(props.lang, metricName(check.row.metric).replace(/^./, ch => ch.toUpperCase()))}
            <Show when={check.tone !== 'neutral'}> {desktopReading(props.snapshot, check.row)}</Show>
            {' · '}{caption(props.lang, check.verdict)}
          </dt>
          <dd>{safeText(check.row.detail ?? '')}</dd>
        </div>
      }</For></dl>
    </details>
  </Show>
}

function Overview(props: OverviewProps) {
  const cards = createMemo(() => desktopMetrics(props.snapshot, props.lang))
  return <>
    <Show when={props.snapshot.auto_fix_comparison}>{comparison =>
      <section class={`obs-section obs-verdict obs-tone-${comparisonTone(comparison().status)}`}>
        <h3>{caption(props.lang, 'Before and after')}</h3>
        <p class="obs-line">{comparisonSummary(comparison())}</p>
      </section>
    }</Show>
    <Issues {...props} overview />
    <Health lang={props.lang} snapshot={props.snapshot} />
    <h3 class="obs-group">{caption(props.lang, 'Session')}</h3>
    <dl class="obs-grid" aria-label={caption(props.lang, 'Session metrics')}><For each={cards()}>{metric =>
      <div class="obs-card">
        <dt class="obs-small obs-label">{caption(props.lang, metric.label)}</dt>
        <dd class={`obs-value obs-tone-${metric.tone}`}>{metric.value}</dd>
        <Show when={metric.detail}><dd class={`obs-small obs-${metric.detailTone ? 'tone-' + metric.detailTone : 'muted'}`}>{metric.detail}</dd></Show>
      </div>
    }</For></dl>
    <Show when={qualitySummary(props.snapshot, props.lang)}>{summary =>
      <Show when={props.actions} fallback={<p class="obs-quality obs-tone-warning">{summary()}</p>}>{run =>
        <button type="button" class="obs-button obs-quality obs-tone-warning"
          onClick={() => run()('view data_quality')}>{summary() + ' · ' + caption(props.lang, 'View details')}</button>
      }</Show>
    }</Show>
  </>
}

function IssueBody(props: Actions & { issue: Issue; index: number; overview: boolean; finding: ReturnType<typeof desktopFinding> }) {
  const steps = () => props.finding.steps
  const commands = () => issueActions(props.issue, props.index, steps()[0], !!props.canFix)
  return <>
    <Show when={props.finding.tip}>{tip =>
      <p class="obs-line">{safeText(tip())}</p>
    }</Show>
    <Show when={!props.overview}>
      <Show when={autoFixId(props.issue) && !commands().preview}>
        <p class="obs-line obs-muted">{caption(props.lang, 'Refresh the current session to preview this fix.')}</p>
      </Show>
      <Show when={props.issue.evidence}><p class="obs-line obs-evidence">{safeText(props.issue.evidence)}</p></Show>
      <For each={props.finding.details}>{line =>
        <p class="obs-line">{safeText(line)}</p>
      }</For>
    </Show>
    <Show when={props.actions} fallback={!props.overview && steps().length > 0 && <p>{caption(props.lang, 'Steps')} {steps().join(', ')}</p>}>{run =>
      <div class="obs-row">
        <For each={props.overview ? steps().slice(0, 1) : steps()}>{(step, i) =>
          <button class="obs-button" classList={{ 'obs-open-step': i() === 0 }} type="button" onClick={() => run()('step ' + step)}
            aria-keyshortcuts={i() === 0 ? 'e' : undefined}
            aria-label={caption(props.lang, 'Inspect step ' + step)}>{caption(props.lang, 'Step ' + step)}</button>
        }</For>
        <button class="obs-button" type="button" aria-keyshortcuts="i"
          onClick={() => run()(commands().analyze)}>{caption(props.lang, 'Ask AI')} (i)</button>
        <Show when={commands().preview}>{preview =>
          <button class="obs-button obs-tone-info" type="button" aria-keyshortcuts="a"
            onClick={() => run()(preview())}>{caption(props.lang, 'Preview fix')} (a)</button>
        }</Show>
      </div>
    }</Show>
  </>
}

function Issues(props: OverviewProps & { overview?: boolean }) {
  const lead = createMemo(() => priorityIndex(props.snapshot.issues))
  const shown = () => props.overview ? props.snapshot.issues.slice(lead(), lead() + 1) : props.snapshot.issues
  const total = () => props.snapshot.counts.issues ?? props.snapshot.issues.length
  const keys = createMemo(() => issueCursorKeys(props.snapshot.issues))
  const [selectedKey, setSelectedKey] = createSignal<string | null | undefined>(undefined)
  createEffect(on(() => props.snapshot.transcript.session_id, () => setSelectedKey(undefined), { defer: true }))
  return <section class="obs-section obs-issues">
    <h3 class="obs-tone-info">{caption(props.lang, props.overview && total() ? 'Top issue' : 'Issues')}{total() > 0 ? ' · ' + total() + (props.overview ? props.lang === 'zh-CN' ? ' 项' : ' total' : '') : ''}</h3>
    <For each={shown()} fallback={<p class="obs-line">{caption(props.lang, props.snapshot.availability?.issues?.status === 'unavailable'
      ? 'Issues unavailable: required evidence was not recorded.' : 'No observed issues.')}</p>}>{(issue, index) => {
      const sourceIndex = () => props.overview ? lead() : index()
      const finding = createMemo(() => desktopFinding(issue, sourceIndex(), !!props.canFix, props.lang))
      const content = () => <IssueBody lang={props.lang} issue={issue} index={sourceIndex()} overview={!!props.overview}
        actions={props.actions} canFix={props.canFix} finding={finding()} />
      if (props.overview) return <div class={`obs-finding obs-tone-${finding().tone}`}>
        <p class="obs-line obs-emphasis">{finding().mark} {finding().title}</p>
        <div class="obs-finding-body">{content()}</div>
      </div>
      const key = () => keys()[index()]!
      const isOpen = () => {
        const chosen = selectedKey()
        if (chosen === null) return false
        if (chosen !== undefined && keys().includes(chosen)) return chosen === key()
        return index() === lead()
      }
      return <details data-obs-issue={index()} open={isOpen()} onToggle={event => {
        const open = (event.currentTarget as HTMLDetailsElement).open
        if (open) setSelectedKey(key())
        else if (selectedKey() === key() || (selectedKey() === undefined && index() === lead())) setSelectedKey(null)
      }}>
        <summary class={`obs-line obs-emphasis obs-tone-${finding().tone}`}>{finding().mark} {finding().title}</summary>
        {content()}
      </details>
    }}</For>
    <Show when={props.overview && shown().length > 0}>
      <button type="button" class="obs-button" onClick={props.openIssues}>{caption(props.lang, 'View issues and evidence')}</button>
    </Show>
    <Show when={!props.overview && total() > shown().length}>
      <Show when={props.actions} fallback={<p class="obs-line obs-small obs-muted">{caption(props.lang, 'Open the live pane for more issues.')}</p>}>{run =>
        <button type="button" class="obs-button" onClick={() => run()('issues')}>{props.lang === 'zh-CN' ? `查看全部 ${total()} 个问题` : `Browse all ${total()} issues`}</button>
      }</Show>
    </Show>
  </section>
}

function Agents(props: Actions & { snapshot: Snapshot }) {
  return <section class="obs-section">
    <h3 class="obs-tone-info">{caption(props.lang, 'Agents')}</h3>
    <For each={props.snapshot.agents} fallback={<p class="obs-line">{caption(props.lang, 'No agent activity recorded.')}</p>}>{agent =>
      <section class="obs-section">
        <p class="obs-line">
          <span class="obs-agent-name obs-tone-agent">{safeText(agent.label)}</span>
          <Show when={agent.type}> <span class="obs-muted">({safeText(agent.type!)})</span></Show>
        </p>
        <Show when={typeof agent.spawned_by_step === 'number' && Number.isSafeInteger(agent.spawned_by_step) && agent.spawned_by_step >= 0}>
          <Show when={props.actions} fallback={<p class="obs-line obs-small obs-tone-info">{caption(props.lang, 'Spawned at step')} #{agent.spawned_by_step}</p>}>{run =>
            <button type="button" class="obs-button obs-tone-info" onClick={() => run()('step ' + agent.spawned_by_step)}>
              {caption(props.lang, 'Spawned at step')} #{agent.spawned_by_step}
            </button>
          }</Show>
        </Show>
        <p class="obs-line">{uiText(props.lang, [quantity(agent.steps, 'step'), quantity(agent.tokens, 'token'), quantity(agent.tool_calls, 'tool')].join(' · '))}
          <Show when={(agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors) !== 0 || agent.unknown_outcomes}>
            {' · '}<span class={`obs-emphasis obs-tone-${agentFailureTone(agent)}`}>
              {failures(agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors, agent.unknown_outcomes, props.lang)}
            </span>
          </Show> · {duration(agent.duration_s)}
        </p>
        <Show when={agent.description}><p class="obs-line obs-muted">{safeText(agent.description!)}</p></Show>
      </section>
    }</For>
  </section>
}

export function DesktopDiagnostics(props: Actions & { snapshot?: Snapshot | EmptySnapshot; tab: number; openIssues(): void; errorsOnly?: boolean; toggleErrors?(): void }) {
  return <>
    <Show when={props.snapshot && !props.snapshot.empty && props.snapshot}>{snapshot => <>
      <Show when={props.tab === 0}><Overview lang={props.lang} snapshot={snapshot()} openIssues={props.openIssues}
        actions={props.actions} canFix={props.canFix} /></Show>
      <Show when={props.tab === 2}><Issues lang={props.lang} snapshot={snapshot()} openIssues={props.openIssues}
        actions={props.actions} canFix={props.canFix} /></Show>
      <Show when={props.tab === 6}>
        <div class="obs-row obs-section">
          <Show when={props.toggleErrors}>
            <button type="button" class="obs-button" aria-keyshortcuts="e" aria-pressed={!!props.errorsOnly}
              onClick={() => props.toggleErrors?.()}>{caption(props.lang, 'Errors only') + ' (E)'}</button>
          </Show>
          <Show when={props.actions}>{run =>
            <button type="button" class="obs-button" onClick={() => run()('timeline')}>{caption(props.lang, 'Browse full timeline')}</button>
          }</Show>
        </div>
      </Show>
      <Show when={props.tab === 0}><h3 class="obs-group">{caption(props.lang, 'Activity')}</h3></Show>
      <Show when={[0, 1, 4, 5].includes(props.tab)}><DesktopCharts lang={props.lang} snapshot={snapshot()} tab={props.tab} actions={props.actions} /></Show>
      <Show when={props.tab === 4}><Agents lang={props.lang} snapshot={snapshot()} actions={props.actions} /></Show>
    </>}</Show>
    <For each={sections(props.snapshot, props.tab, 0, 'desktop', props.errorsOnly, props.lang)}>{section =>
      <section class="obs-section">
        <h3 class="obs-tone-info">{caption(props.lang, section.title)}</h3>
        <For each={section.lines}>{(line, i) =>
          <Show when={section.stepAt?.[i()] !== undefined && props.actions} fallback={<p class="obs-line">{line}</p>}>{run =>
            <button class={`obs-button obs-step obs-tone-${section.stepTone?.[i()] ?? 'info'}`} type="button" onClick={() => run()('step ' + section.stepAt![i()])}>{line}</button>
          }</Show>
        }</For>
        <Show when={section.citations?.length}>
          <div class="obs-row">
            <For each={section.citations}>{step =>
              <button class="obs-button obs-tone-info" type="button" disabled={!props.actions} onClick={() => props.actions?.('step ' + step)}>{caption(props.lang, 'Step')} {step}</button>
            }</For>
          </div>
        </Show>
        <Show when={section.actions?.length}>
          <div class="obs-row">
            <For each={section.actions}>{action =>
              <button class="obs-button obs-tone-info" type="button" disabled={!props.actions} onClick={() => props.actions?.(action.command)}>{caption(props.lang, action.label)}</button>
            }</For>
          </div>
        </Show>
      </section>
    }</For>
  </>
}
