import { For, type JSX } from 'solid-js'
import { resultFragments } from './presentation.js'
import { parseArgs } from './shared/args.js'
import { tableBlocks } from './shared/terminal-tables.js'
import { safeText, sessionPickerItems } from './tui-model.js'
import { caption } from './ui-language.js'
import type { Language } from './shared/language.js'
import type { EmptySnapshot, Snapshot } from './types.js'

export const resultStyles = `
.obs-ui .obs-output{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;overflow-wrap:anywhere}
.obs-ui .obs-output :is(h3,p,ul,ol,pre){margin:0}
.obs-ui .obs-output h3{font-size:14px;color:var(--text-strong);font-weight:600}
.obs-ui .obs-output strong{font-weight:600;color:var(--text-strong)}
.obs-ui .obs-output em{font-style:italic}
.obs-ui .obs-output :is(ul,ol){padding-inline-start:1.6em;list-style:disc}
.obs-ui .obs-output ol{list-style:decimal}
.obs-ui .obs-output li+li{margin-top:4px}
.obs-ui .obs-output :is(p,pre){white-space:pre-wrap}
.obs-ui .obs-output :is(.obs-literal,code){font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}
.obs-ui .obs-output :is(pre,code){padding:2px 4px;background:color-mix(in srgb,currentColor 6%,transparent);border-radius:4px}
.obs-ui .obs-output pre{padding:10px 12px}
.obs-ui .obs-output pre code{padding:0;background:none}
.obs-ui .obs-result-table{overflow-x:auto;border:1px solid color-mix(in srgb,currentColor 16%,transparent);border-radius:7px}
.obs-ui .obs-result-table:focus-visible{outline:2px solid var(--obs-info);outline-offset:2px}
.obs-ui .obs-result-table table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
.obs-ui .obs-result-table :is(th,td){min-width:7ch;max-width:42ch;padding:6px 10px;text-align:start;vertical-align:top;white-space:pre-wrap}
.obs-ui .obs-result-table th{font-weight:600;color:var(--text-strong);background:color-mix(in srgb,currentColor 8%,transparent)}
.obs-ui .obs-result-table tbody tr:nth-child(even){background:color-mix(in srgb,currentColor 4%,transparent)}
.obs-ui .obs-session-list{display:grid;grid-template-columns:minmax(0,1fr);gap:6px}
.obs-ui button.obs-session-pick{display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;padding:8px 10px;text-align:start;border-radius:7px}
.obs-ui .obs-session-pick-title{font-weight:600;color:var(--text-strong)}
.obs-ui .obs-session-pick-meta{font-size:12px;opacity:.78}
`

// Only create known elements with text children. Model HTML, links and images
// remain inert, even in replies that quote untrusted tool output.
function inline(text: string): JSX.Element {
  const parts: JSX.Element[] = []
  let start = 0
  for (const match of text.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g)) {
    if (match.index > start) parts.push(text.slice(start, match.index))
    parts.push(match[1] ? <code>{match[1]}</code> : match[2] ? <strong>{match[2]}</strong> : <em>{match[3]}</em>)
    start = match.index + match[0].length
  }
  return parts.length ? [...parts, text.slice(start)] : text
}

function prose(text: string): JSX.Element {
  const lines = text.split('\n'), blocks: JSX.Element[] = []
  const item = /^\s*(?:[-+*]|(\d{1,9})\.)\s+(.+)$/
  const heading = /^#{1,6}\s+(.+)$/
  for (let i = 0; i < lines.length;) {
    const line = lines[i++]!
    if (!line.trim()) continue
    const title = heading.exec(line)
    if (title) { blocks.push(<h3>{inline(title[1]!)}</h3>); continue }
    const first = item.exec(line)
    if (first) {
      const items = [<li>{inline(first[2]!)}</li>]
      while (i < lines.length) {
        const next = item.exec(lines[i]!)
        if (!next || !!next[1] !== !!first[1]) break
        // Preserve skipped issue/step numbers in explicit model lists.
        items.push(<li value={next[1] ? Number(next[1]) : undefined}>{inline(next[2]!)}</li>)
        i++
      }
      blocks.push(first[1] ? <ol start={Number(first[1])}>{items}</ol> : <ul>{items}</ul>)
      continue
    }
    const start = i - 1
    while (i < lines.length && lines[i]!.trim() && !heading.test(lines[i]!) && !item.test(lines[i]!)) i++
    blocks.push(<p>{inline(lines.slice(start, i).join('\n'))}</p>)
  }
  return blocks
}

const tables = new Set(['view', 'issues', 'health', 'patterns', 'agents', 'context', 'timeline', 'compare', 'scorecard', 'labels'])
const replies = new Set(['analyze', 'fixes', 'brief'])

export function DesktopResult(props: {
  lang?: Language
  text: string
  args: string
  snapshot?: Snapshot | EmptySnapshot
  data?: unknown
  currentSessionID?: string
  onOpenSession?(args: string): void
}) {
  const content = () => {
    const { sub } = parseArgs(props.args)
    const model = replies.has(sub)
    const text = safeText(props.text || caption(props.lang, 'Loading…'))
    if (sub === 'sessions' && props.onOpenSession) {
      const picks = sessionPickerItems(props.data, props.args, props.currentSessionID)
      if (picks.length) {
        const open = props.onOpenSession
        return <div class="obs-session-list" role="list" aria-label={props.lang === 'zh-CN' ? '会话列表' : 'Sessions'}>
          <p class="obs-small obs-muted">{caption(props.lang, 'Select a session to open in the live pane:')}</p>
          <For each={picks}>{item =>
            <button type="button" class="obs-button obs-session-pick" onClick={() => open(item.command)}>
              <span class={`obs-session-pick-title${item.current ? ' obs-tone-info' : ''}`}>
                {item.current ? '● ' : ''}{item.title}{item.current ? props.lang === 'zh-CN' ? ' · 当前' : ' · current' : ''}
              </span>
              {item.meta ? <span class="obs-session-pick-meta">{item.meta}</span> : null}
            </button>
          }</For>
        </div>
      }
    }
    const blocks = model || tables.has(sub) ? tableBlocks(text) : []
    // Bound DOM work even for pathological replies containing thousands of
    // empty cells. Fall back to the complete literal result, never drop rows.
    const cells = blocks.reduce((total, block) => block.kind === 'table' ? total + block.headers.length * (1 + block.rows.length) : total, 0)
    if (cells > 8000 || (model && (text.match(/[\n`*]/g)?.length ?? 0) > 8000)) return <p class="obs-literal">{text}</p>
    if (!model && !blocks.some(block => block.kind === 'table')) {
      return <p class="obs-literal"><For each={resultFragments(text, props.snapshot, props.data)}>{fragment =>
        <span class={`obs-tone-${fragment.tone ?? 'neutral'}${fragment.emphasis === 'key' ? ' obs-key' : fragment.emphasis === 'value' ? ' obs-emphasis' : ''}`}>{fragment.text}</span>
      }</For></p>
    }
    const cell = (value: string) => model ? inline(value) : value
    return blocks.map(block => {
      if (block.kind === 'table') return <div class="obs-result-table" role="region" aria-label={`${sub} results · ${block.rows.length} ${block.rows.length === 1 ? 'row' : 'rows'}`} tabIndex={0}>
        <table>
          <thead><tr>{block.headers.map(header => <th scope="col">{cell(header)}</th>)}</tr></thead>
          <tbody>{block.rows.map(row => <tr>{row.map(value => <td>{cell(value)}</td>)}</tr>)}</tbody>
        </table>
      </div>
      if (!model) return block.text.trim() ? <p>{block.text}</p> : null
      return block.kind === 'code' ? <pre><code>{block.code}</code></pre> : prose(block.text)
    })
  }
  return <div class="obs-output" aria-live="polite">{content()}</div>
}
