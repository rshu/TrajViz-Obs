import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { analyzeSelection, parseArgs, valueArgv } from '../../hooks/lib/args.js'
import { CANCELLED, displayText, fmtInt, nextCue } from '../../hooks/lib/display.js'
import { costText } from '../../shared/statusline.js'
import { atomicJSON } from '../../opencode/src/runtime.js'
import { inspectSource } from '../../opencode/src/source-info.js'
import type { Backend } from './backend.js'
import type { Outcome } from './telemetry.js'
import { protectNativeOutput } from './outputs.js'

type Prompt = { index: number; system: string; prompt: string; max_tokens: number; timeout_s: number; delay_s?: number }
type Plan = { hash: string; plan: { calls: number; approx_input_tokens: number }; prompts?: Prompt[]; path: string; env_model?: string; thread_text?: string }
type Usage = { input: number; output: number; cacheRead?: number; cacheWrite?: number; cost?: { total: number; totalFromProvider?: boolean } }
export type Result = {
  text: string; outcome?: Outcome; path?: string; data?: unknown
  answer?: { owner: string; feature: 'analyze' | 'fixes' | 'label'; text: string }
}

/** Pi reports fresh input separately from cache reads/writes. Reasoning is already in output. */
function nativeUsage(samples: Usage[], calls: number): string {
  if (!calls) return ''
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  // An all-zero placeholder from a provider that did not report usage is not a free call.
  const rows = samples.filter(row => row && valid(row.input) && valid(row.output) &&
    [row.input, row.output, row.cacheRead, row.cacheWrite].some(n => valid(n) && n > 0))
  if (!rows.length) return 'Token usage unavailable'
  const coverage = rows.length < calls ? ` (${rows.length}/${calls} calls)` : ''
  const parts = ['Tokens' + coverage]
  for (const [key, label] of [['input', 'input'], ['output', 'output'], ['cacheRead', 'cache read'], ['cacheWrite', 'cache write']] as const) {
    if (!rows.every(row => valid(row[key]))) continue
    const total = rows.reduce((sum, row) => sum + row[key]!, 0)
    if (total || key === 'input' || key === 'output') parts.push(fmtInt(total) + ' ' + label)
  }
  if (rows.length === calls && rows.every(({ cost }) => cost && Number.isFinite(cost.total) &&
    (cost.total > 0 || (cost.total === 0 && cost.totalFromProvider)))) {
    const usd = rows.reduce((sum, row) => sum + row.cost!.total, 0)
    const source = rows.every(row => row.cost?.totalFromProvider) ? 'provider' : 'estimate'
    parts.push(costText({ usd, source }, 4))
  }
  return parts.join(' · ')
}

export type ModelConfirmation = (title: string, message: string, signal: AbortSignal) => Promise<boolean>
export async function runModel(backend: Backend, ctx: ExtensionContext, input: string, signal: AbortSignal, progress: (text: string) => void,
  confirm: ModelConfirmation = (title, message, signal) => ctx.ui.confirm(title, message, { signal })): Promise<Result> {
  const { sub: feature, flags } = parseArgs(input)
  const owner = ctx.sessionManager.getSessionId()
  const env = backend.options.llm === 'env'
  const explicit = feature === 'label' && typeof flags.model === 'string' ? flags.model : undefined
  const planning = ['--feature', feature, ...(env ? ['--env-plan', ...(explicit ? valueArgv('model', explicit) : [])] : [])]
  if (feature === 'label') await protectNativeOutput(ctx, [flags.out, flags.o])
  const selection = feature === 'analyze' ? analyzeSelection(input) : undefined
  const selector = selection ? selection.session : (typeof flags.session === 'string' ? flags.session : undefined)
  const capturedID = selection ? selection.captureSessionId : (typeof flags['session-id'] === 'string' ? flags['session-id'] : undefined)
  const source = await backend.source(ctx, selector, signal, capturedID)
  const extras: string[] = []
  if (selection?.once) extras.push('--once')
  if (selection?.fresh) extras.push('--new')
  if (feature === 'analyze' && selection?.question) extras.push(...valueArgv('question', selection.question))
  if (feature === 'fixes' && flags.limit !== undefined) extras.push('--limit', String(flags.limit))
  let preflight: Plan | { empty: true; reason: string } | undefined
  if (feature === 'label') {
    extras.push('--max-steps', String(flags['max-steps'] ?? backend.options.labelMaxSteps ?? 50))
    for (const key of ['taxonomy', 'max-content-chars', 'max-tokens', 'temperature', 'delay', 'user-phase', 'user-action']) if (flags[key] !== undefined) extras.push(...valueArgv(key, String(flags[key])))
    if (flags['assistant-only']) extras.push('--assistant-only')
    if (flags.out ?? flags.o) extras.push(...valueArgv('out', String(flags.out ?? flags.o)))
    // Validate user-selected output against the actual input before freezing it.
    preflight = await backend.runtime.run<Plan | { empty: true; reason: string }>(['llm-prompt', ...source.argv, ...extras, ...planning], signal)
  }
  let argv = [...source.argv, ...extras]
  let bundled = false
  if (selector) {
    const inspected = await inspectSource(source.transcript)
    const frozen = path.join(source.artifacts, 'inputs', `${randomUUID()}.zip`)
    // Bundle compound imports, including their companion logs. Plain files can also
    // use the bundle contract, which preserves source hashes and output protections.
    if (inspected.compound || inspected.bytes) {
      const bundle = await backend.runtime.run<{ path: string }>(['bundle', '--transcript', source.transcript, '--artifacts', source.artifacts,
        ...(source.captureSessionID ? valueArgv('session-id', source.captureSessionID) : []), '--out', frozen], signal, 600_000)
      argv = argv.map(value => value === source.transcript ? bundle.path : value)
      bundled = true
    }
  }
  const prepared = !bundled && preflight
    ? preflight
    : await backend.runtime.run<Plan | { empty: true; reason: string }>(['llm-prompt', ...argv, ...planning], signal)
  if ('empty' in prepared) return { text: prepared.reason, outcome: 'empty' }
  const configured = explicit ?? (feature === 'label' ? backend.options.labelModel : backend.options.analysisModel)
  let model = ctx.model
  if (!env && configured && configured !== 'session') {
    const slash = configured.indexOf('/')
    if (slash <= 0) throw new Error('Model names use provider/model, or session.')
    model = ctx.modelRegistry.find(configured.slice(0, slash), configured.slice(slash + 1))
    if (!model) throw new Error(`The configured ${feature} model is unavailable. Select a model in Pi.`)
  }
  if (!env && !model) throw new Error('Select a Pi model before using AI analysis or labeling.')
  const modelName = env ? prepared.env_model ?? explicit ?? 'environment provider' : `${model!.provider}/${model!.id}`
  const calls = prepared.plan.calls
  const details = `${modelName} · ${calls} model call${calls === 1 ? '' : 's'}`
  const activity = feature === 'label' ? 'Label steps' : feature === 'fixes' ? 'Review fixes' : 'Analyze session'
  const line = [prepared.thread_text ?? activity, details, `~${fmtInt(prepared.plan.approx_input_tokens)} input tokens`].join('\n')
  progress(line)
  if (prepared.plan.calls > 4) {
    if (!ctx.hasUI) return { text: `${line}\nMore than four calls require an interactive confirmation. Reduce --max-steps or --limit.`, outcome: 'confirmation' }
    const accepted = await confirm('Run model analysis?', `${line}\nThis uses your model provider and may incur usage charges.`, signal)
    signal.throwIfAborted()
    if (!accepted) return { text: CANCELLED, outcome: 'cancelled' }
  }
  signal.throwIfAborted()
  if (ctx.sessionManager.getSessionId() !== owner) throw new Error('Session changed. Run the command again.')
  let doc: Record<string, unknown>
  let measured = ''
  if (env) {
    doc = await backend.runtime.run([feature === 'analyze' ? 'ask' : feature, ...argv, ...(explicit ? valueArgv('model', explicit) : []),
      ...(prepared.env_model ? ['--plan-hash', prepared.hash] : [])], signal, 600_000)
    if (typeof doc.usage_text === 'string') measured = doc.usage_text
  } else {
    const plan: Plan = prepared.prompts ? prepared : JSON.parse(await readFile(prepared.path, 'utf8'))
    if (plan.hash !== prepared.hash || !plan.prompts || plan.prompts.length !== plan.plan.calls) throw new Error('Model prompt plan changed. Run the command again.')
    const replies: { index: number; text?: string; error?: string }[] = []
    const usage: Usage[] = []
    for (const prompt of plan.prompts) {
      signal.throwIfAborted()
      progress(`${line}\nRunning call ${replies.length + 1} of ${plan.prompts.length}…`)
      if (prompt.delay_s) await delay(prompt.delay_s * 1000, undefined, { signal })
      if (ctx.sessionManager.getSessionId() !== owner) throw new Error('Session changed. Run the command again.')
      try {
        const stream = ctx.modelRegistry.streamSimple(model!, { systemPrompt: prompt.system,
          messages: [{ role: 'user', content: prompt.prompt, timestamp: Date.now() }] },
        { maxTokens: prompt.max_tokens, ...(typeof flags.temperature === 'string' ? { temperature: Number(flags.temperature) } : {}),
          signal: AbortSignal.any([signal, AbortSignal.timeout(prompt.timeout_s * 1000)]) })
        const response = await stream.result()
        // Providers can bill for failed or empty completions.
        if (response.usage) usage.push(response.usage)
        if (!['stop', 'length'].includes(response.stopReason)) throw new Error(response.errorMessage ?? `Pi model call did not complete (${response.stopReason}).`)
        const text = response.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
        if (!text.trim()) throw new Error('Pi model returned an empty response.')
        if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('Model response exceeded 1 MiB.')
        replies.push({ index: prompt.index, text })
      } catch (error) {
        signal.throwIfAborted()
        replies.push({ index: prompt.index, error: error instanceof Error ? error.message : String(error) })
      }
    }
    signal.throwIfAborted()
    measured = nativeUsage(usage, calls)
    try {
      if (ctx.sessionManager.getSessionId() !== owner) throw new Error('Session changed. Run the command again.')
      const file = path.join(source.artifacts, 'replies', `${randomUUID()}.json`)
      await atomicJSON(file, { hash: plan.hash, replies, usage })
      doc = await backend.runtime.run(['llm-apply', ...argv, '--feature', feature, '--replies', file, ...(feature === 'label' ? ['--model', modelName] : [])], signal, 600_000)
    } catch (error) {
      signal.throwIfAborted()
      if (!measured) throw error
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n${measured}`, { cause: error })
    }
  }
  const errors = [doc.error, ...(Array.isArray(doc.errors) ? doc.errors : [])].filter(Boolean)
  const saved = typeof doc.path === 'string' ? doc.path : typeof doc.history_path === 'string' ? doc.history_path : undefined
  const thread = typeof doc.thread_text === 'string' ? doc.thread_text : prepared.thread_text
  const body = typeof doc.reply === 'string' ? doc.reply : typeof doc.text === 'string' ? doc.text : ''
  const lines = [thread, details, measured, body]
  if (errors.length && !body.includes('\nErrors:\n')) lines.push('Model errors: ' + errors.join('; '))
  if (saved && feature === 'label' && !body.includes('/obs labels ')) lines.push('Saved to ' + saved)
  if (!errors.length && feature === 'label' && saved && !selector && !flags.out && !flags.o) lines.push(nextCue('label'))
  if (!errors.length && feature === 'analyze' && body.trim() && !selector && !selection?.once) lines.push(nextCue('analyze'))
  const result: Result = { text: lines.filter(Boolean).join('\n'), data: doc, ...(saved ? { path: saved } : {}) }
  if (errors.length) result.outcome = 'error'
  if (body.trim() && (feature === 'fixes' || (feature === 'analyze' && !errors.length))) {
    result.answer = { owner, feature, text: displayText(body) }
  } else if (feature === 'label' && typeof doc.labels_command === 'string' &&
    /^\/obs labels [^\r\n]+$/.test(doc.labels_command) && doc.labels_command === displayText(doc.labels_command) &&
    body.endsWith(doc.labels_command)) {
    result.answer = { owner, feature, text: doc.labels_command }
  }
  return result
}
