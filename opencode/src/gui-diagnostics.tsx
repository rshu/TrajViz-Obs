import { For, Show, createMemo } from 'solid-js'
import { comparisonSummary } from './shared/comparison-summary.js'
import { DesktopCharts } from './gui-charts.js'
import { autoFixId, issueLabel, statusIcon, UNKNOWN } from './shared/display.js'
import { agentFailureTone, comparisonTone, fixPreviewRows, healthRowLabel, healthRowTone, metricTone } from './presentation.js'
import { duration, issueActions, issueDetails, issueSteps, metricName, failures, metrics, percent, qualitySummary, quantity, safeText, sections } from './tui-model.js'
import type { EmptySnapshot, Issue, Snapshot } from './types.js'

type Actions = { actions?(command: string): void; canFix?: boolean }
type OverviewProps = Actions & { snapshot: Snapshot; openIssues(): void }

export const diagnosticsStyles = `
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

export function FixReview(props: { message: string; cancel(): void; apply(): void }) {
  return <>
    <div class="obs-scroll" tabIndex={0} aria-label="Proposed change">
      <For each={fixPreviewRows(props.message)}>{row =>
        <div class={`obs-line obs-tone-${row.tone}${row.tone === 'success' ? ' obs-diff' : ''}`}>{row.text}</div>
      }</For>
    </div>
    <footer class="obs-footer obs-row">
      <button type="button" class="obs-button" onClick={props.cancel}>Cancel</button>
      <button type="button" class="obs-button obs-tone-info" onClick={props.apply}>Apply fix</button>
      <span class="obs-small obs-muted">Enter/y apply · Esc/n cancel</span>
    </footer>
  </>
}

/** The closed summary reports verdicts only. Native disclosure keeps the
 * evidence reachable by touch and keyboard and preserves focus on refresh. */
function Health(props: { snapshot: Snapshot }) {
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
        <span>Health</span>
        <For each={counts()}>{item =>
          <span class={`obs-health-count obs-tone-${item.tone}`}>{statusIcon(item.tone) || UNKNOWN} {item.count} {item.text}</span>
        }</For>
      </summary>
      <dl><For each={checks()}>{check =>
        <div>
          <dt class={`obs-tone-${check.tone}`}>
            {metricName(check.row.metric).replace(/^./, ch => ch.toUpperCase())}
            <Show when={check.tone !== 'neutral'}> {safeText(check.row.label)}</Show>
            {' · '}{check.verdict}
          </dt>
          <dd>{safeText(check.row.detail ?? '')}</dd>
        </div>
      }</For></dl>
    </details>
  </Show>
}

function Overview(props: OverviewProps) {
  const cards = createMemo(() => {
    const items = metrics(props.snapshot)
    if (!items.some(metric => metric.label === 'Cost')) {
      items.push({ label: 'Cost', value: UNKNOWN, detail: 'Not reported' })
    }
    return items.map(item => {
      const tone = metricTone(props.snapshot, item.label)
      const value = item.label === 'Cache efficiency' && tone === 'neutral' ? UNKNOWN : safeText(item.value)
      // The failure glyph belongs to the outcome, never to the total number of calls.
      if (item.label === 'Tools') {
        const { failed, unknown, success_rate } = props.snapshot.tools
        const outcome = failed || unknown ? failures(failed, unknown) : item.detail
        const rate = failed && success_rate != null ? ` · ${percent(success_rate)} success` : ''
        const detail = [statusIcon(tone), outcome].filter(Boolean).join(' ') + rate
        return { ...item, tone: 'info' as const, value, detail, detailTone: tone }
      }
      return { ...item, tone, value, detailTone: undefined }
    })
  })
  return <>
    <Show when={props.snapshot.auto_fix_comparison}>{comparison =>
      <section class={`obs-section obs-verdict obs-tone-${comparisonTone(comparison().status)}`}>
        <h3>Before and after</h3>
        <p class="obs-line">{comparisonSummary(comparison())}</p>
      </section>
    }</Show>
    <Issues {...props} overview />
    <Health snapshot={props.snapshot} />
    <dl class="obs-grid" aria-label="Session metrics"><For each={cards()}>{metric =>
      <div class="obs-card">
        <dt class="obs-small obs-label">{metric.label}</dt>
        <dd class={`obs-value obs-tone-${metric.tone}`}>{statusIcon(metric.tone) && statusIcon(metric.tone) + ' '}{metric.value}</dd>
        <Show when={metric.detail}><dd class={`obs-small obs-${metric.detailTone ? 'tone-' + metric.detailTone : 'muted'}`}>{metric.detail}</dd></Show>
      </div>
    }</For></dl>
    <Show when={qualitySummary(props.snapshot)}>{summary =>
      <Show when={props.actions} fallback={<p class="obs-quality obs-tone-warning">{summary()}</p>}>{run =>
        <button type="button" class="obs-button obs-quality obs-tone-warning"
          onClick={() => run()('view data_quality')}>{summary()} · View details</button>
      }</Show>
    }</Show>
  </>
}

function IssueBody(props: Actions & { issue: Issue; index: number; overview: boolean }) {
  const steps = () => issueSteps(props.issue)
  const commands = () => issueActions(props.issue, props.index, steps()[0], !!props.canFix)
  return <>
    <Show when={props.issue.suggestion || props.issue.why}>{tip =>
      <p class="obs-line">{safeText(tip())}</p>
    }</Show>
    <Show when={!props.overview}>
      <Show when={autoFixId(props.issue) && !commands().preview}>
        <p class="obs-line obs-muted">Open the current session’s live pane and refresh to preview this fix.</p>
      </Show>
      <Show when={props.issue.evidence}><p class="obs-line obs-evidence">{safeText(props.issue.evidence)}</p></Show>
      <For each={issueDetails(props.issue)}>{line =>
        <p class="obs-line">{safeText(line)}</p>
      }</For>
    </Show>
    <Show when={props.actions} fallback={!props.overview && steps().length > 0 && <p>Steps {steps().join(', ')}</p>}>{run =>
      <div class="obs-row">
        <For each={props.overview ? steps().slice(0, 1) : steps()}>{step =>
          <button class="obs-button" type="button" onClick={() => run()('step ' + step)}>Inspect step {step}</button>
        }</For>
        <button class="obs-button" type="button" aria-keyshortcuts={props.overview ? undefined : 'i'}
          onClick={() => run()(commands().analyze)}>Ask AI{!props.overview && ' (i)'}</button>
        <Show when={commands().preview}>{preview =>
          <button class="obs-button obs-tone-info" type="button" aria-keyshortcuts={props.overview ? undefined : 'a'}
            onClick={() => run()(preview())}>Preview fix{!props.overview && ' (a)'}</button>
        }</Show>
      </div>
    }</Show>
  </>
}

function Issues(props: OverviewProps & { overview?: boolean }) {
  const shown = () => props.overview ? props.snapshot.issues.slice(0, 1) : props.snapshot.issues
  const total = () => props.snapshot.counts.issues ?? props.snapshot.issues.length
  return <section class="obs-section obs-issues">
    <h3 class="obs-tone-info">{props.overview && total() ? 'Top issue' : 'Issues'}{total() > 0 ? ' · ' + total() + (props.overview ? ' total' : '') : ''}</h3>
    <For each={shown()} fallback={<p class="obs-line">{props.snapshot.availability?.issues?.status === 'unavailable'
      ? 'Issues unavailable: required evidence was not recorded.' : 'No observed issues.'}</p>}>{(issue, index) => {
      const tone = issue.kind === 'error' ? 'danger' : 'warning'
      const content = () => <IssueBody issue={issue} index={index()} overview={!!props.overview}
        actions={props.actions} canFix={props.canFix} />
      if (props.overview) return <>
        <p class={`obs-line obs-emphasis obs-tone-${tone}`}>{statusIcon(tone)} {safeText(issueLabel(issue, index()))}</p>
        {content()}
      </>
      return <details data-obs-issue={index()} open={index() === 0}>
        <summary class={`obs-line obs-emphasis obs-tone-${tone}`}>{statusIcon(tone)} {safeText(issueLabel(issue, index()))}</summary>
        {content()}
      </details>
    }}</For>
    <Show when={props.overview && shown().length > 0}>
      <button type="button" class="obs-button" onClick={props.openIssues}>View issues and evidence</button>
    </Show>
    <Show when={!props.overview && total() > shown().length}>
      <Show when={props.actions} fallback={<p class="obs-line obs-small obs-muted">Open the live pane for more issues.</p>}>{run =>
        <button type="button" class="obs-button" onClick={() => run()('issues')}>Browse all {total()} issues</button>
      }</Show>
    </Show>
  </section>
}

function Agents(props: Actions & { snapshot: Snapshot }) {
  return <section class="obs-section">
    <h3 class="obs-tone-info">Agents</h3>
    <For each={props.snapshot.agents} fallback={<p class="obs-line">No agent activity recorded.</p>}>{agent =>
      <section class="obs-section">
        <p class="obs-line">
          <span class="obs-agent-name obs-tone-agent">{safeText(agent.label)}</span>
          <Show when={agent.type}> <span class="obs-muted">({safeText(agent.type!)})</span></Show>
        </p>
        <Show when={typeof agent.spawned_by_step === 'number' && Number.isSafeInteger(agent.spawned_by_step) && agent.spawned_by_step >= 0}>
          <Show when={props.actions} fallback={<p class="obs-line obs-small obs-tone-info">Spawned at step #{agent.spawned_by_step}</p>}>{run =>
            <button type="button" class="obs-button obs-tone-info" onClick={() => run()('step ' + agent.spawned_by_step)}>
              Spawned at step #{agent.spawned_by_step}
            </button>
          }</Show>
        </Show>
        <p class="obs-line">{quantity(agent.steps, 'step')} · {quantity(agent.tokens, 'token')} · {quantity(agent.tool_calls, 'tool')}
          <Show when={(agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors) !== 0 || agent.unknown_outcomes}>
            {' · '}<span class={`obs-emphasis obs-tone-${agentFailureTone(agent)}`}>
              {failures(agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors, agent.unknown_outcomes)}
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
      <Show when={props.tab === 0}><Overview snapshot={snapshot()} openIssues={props.openIssues}
        actions={props.actions} canFix={props.canFix} /></Show>
      <Show when={props.tab === 2}><Issues snapshot={snapshot()} openIssues={props.openIssues}
        actions={props.actions} canFix={props.canFix} /></Show>
      <Show when={props.tab === 6}>
        <div class="obs-row obs-section">
          <Show when={props.toggleErrors}>
            <button type="button" class="obs-button" aria-keyshortcuts="e" aria-pressed={!!props.errorsOnly}
              onClick={() => props.toggleErrors?.()}>Errors only (E)</button>
          </Show>
          <Show when={props.actions}>{run =>
            <button type="button" class="obs-button" onClick={() => run()('timeline')}>Browse full timeline</button>
          }</Show>
        </div>
      </Show>
      <Show when={[0, 1, 4, 5].includes(props.tab)}><DesktopCharts snapshot={snapshot()} tab={props.tab} actions={props.actions} /></Show>
      <Show when={props.tab === 4}><Agents snapshot={snapshot()} actions={props.actions} /></Show>
    </>}</Show>
    <For each={sections(props.snapshot, props.tab, 0, 'desktop', props.errorsOnly)}>{section =>
      <section class="obs-section">
        <h3 class="obs-tone-info">{section.title}</h3>
        <For each={section.lines}>{(line, i) =>
          <Show when={section.stepAt?.[i()] !== undefined && props.actions} fallback={<p class="obs-line">{line}</p>}>{run =>
            <button class={`obs-button obs-step obs-tone-${section.stepTone?.[i()] ?? 'info'}`} type="button" onClick={() => run()('step ' + section.stepAt![i()])}>{line}</button>
          }</Show>
        }</For>
        <Show when={section.citations?.length}>
          <div class="obs-row">
            <For each={section.citations}>{step =>
              <button class="obs-button obs-tone-info" type="button" disabled={!props.actions} onClick={() => props.actions?.('step ' + step)}>Step {step}</button>
            }</For>
          </div>
        </Show>
        <Show when={section.actions?.length}>
          <div class="obs-row">
            <For each={section.actions}>{action =>
              <button class="obs-button obs-tone-info" type="button" disabled={!props.actions} onClick={() => props.actions?.(action.command)}>{action.label}</button>
            }</For>
          </div>
        </Show>
      </section>
    }</For>
  </>
}
