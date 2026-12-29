import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'
import { tr, type Language } from '../../shared/language'
import { horizontalRule } from '../../shared/tui-widgets'
import { CANCELLED, displayText } from '../lib/display'
import type { Els } from './widgets'

// Keep the preview only for this dialog's lifetime. In particular, the approval
// token stays with the command that requested the dialog, never in UI state.
type Copy = { owner: string; text: string; purpose: 'retry' | 'instruction'; status?: string }
type Question = { id: string; message: string; action: string; accepted?: boolean; copy?: Copy; update?: boolean }
let pending: Question | undefined
// A previously opened id can reuse a cached rendering and its old buttons.
let sequence = 0

/** Cancel has focus on open. Tab advances to the adjacent action. */
export function confirmKeys(action: string): string {
  const verb = action === 'Apply fix' ? 'apply' : action === 'Update' ? 'update' : action === 'Remove copy' ? 'remove' : 'run'
  return `y or Tab then Enter to ${verb} · Esc/n cancel`
}

/** Return undefined where a native pane cannot be shown, false on dismissal. */
export async function confirmAction($: EngineInterface, message: string, action: string, full = false): Promise<boolean | undefined> {
  return review($, { id: `obs-confirm-${++sequence}`, message: displayText(message), action }, full)
}

/** An update changes installed files. Require a deliberate choice, with Cancel focused. */
export async function confirmUpdate($: EngineInterface, message: string, full = false): Promise<boolean> {
  const question = { id: `obs-confirm-${++sequence}`, message: displayText(message), action: 'Update', update: true }
  const approved = await review($, question, full)
  if (approved !== undefined) return approved
  // A remote surface may have a native question dialog but no local pane.
  return confirmChoice($, question.message, question.action)
}

// Use the same feedback when the host only supports a native question.
export async function confirmChoice($: EngineInterface, message: string, action: string): Promise<boolean> {
  try {
    if (await $.ui.ask(message, ['Cancel', action]) === action) return true
    $.ui.toast(CANCELLED)
  } catch { /* No question surface. Leave the action unapproved. */ }
  return false
}

/** A mid-turn command result can enter model context even with isTextDisplayOnly.
 * Keep the original prompt out of the result and never submit it automatically. */
export async function reviewRetry($: EngineInterface, owner: string, text: string): Promise<string> {
  if (pending) return 'Close the previous review and run /obs auto_fix --retry again.'
  const shown = await review($, { id: `obs-confirm-${++sequence}`, message: displayText(text), action: 'Copy prompt',
    copy: { owner, purpose: 'retry', text: displayText(text) } }, true)
  return shown === undefined ? 'Cannot show the original prompt here. Run /obs auto_fix --retry in the fork’s terminal.' : 'Prompt review closed. Nothing was sent.'
}

/** Read-only even on Enter. Only the reviewed instruction can reach the clipboard. */
export async function reviewInstruction($: EngineInterface, owner: string, message: string, text: string): Promise<boolean> {
  if (pending) return false
  const shown = await review($, { id: `obs-confirm-${++sequence}`, message: displayText(message), action: 'Copy instruction',
    copy: { owner, purpose: 'instruction', text } }, true)
  return shown !== undefined
}

/** Style the worker's plain-text warning and addition. No display text is executable. */
export function fixPreview(els: Els, message: string): RenderElement {
  const { Box, Text } = els
  const lines = displayText(message).split('\n')
  const blocks: RenderElement[] = []
  let additions: string[] = []
  const flushAdditions = () => {
    if (!additions.length) return
    const group = additions
    additions = []
    blocks.push(
      <Box flexDirection="column" borderStyle="round" borderColor="success" paddingX={1}>
        {group.map(line => <Text color="success" weight="semibold" wrap="wrap">{line}</Text>)}
      </Box>,
    )
  }
  for (const line of lines) {
    if (line.startsWith('+ - ')) {
      additions.push(line)
      continue
    }
    flushAdditions()
    if (/^[⚠!]/.test(line)) blocks.push(<Text color="warning" weight="semibold" wrap="wrap">{line.replace(/^⚠/, '!')}</Text>)
    else if (line.startsWith('- ')) blocks.push(<Text color="error" wrap="wrap">{line}</Text>)
    else blocks.push(<Text wrap="wrap">{line}</Text>)
  }
  flushAdditions()
  return <Box flexDirection="column">{blocks}</Box>
}

async function review($: EngineInterface, question: Question, full: boolean): Promise<boolean | undefined> {
  if (pending) return false
  pending = question
  try {
    const result = await $.ui.open({
      id: question.id, title: question.copy?.purpose === 'retry' ? 'Original prompt' : 'Review', focus: true, closeOnEscape: true, holdToasts: true,
      columns: 68, rows: 16, wait: true, ...(full ? { placement: 'full' as const } : {}),
    })
    if (pending !== question) return false
    if (!result.isPlaced) return undefined
    const approved = question.accepted === true && result.origin?.kind === 'plugin' && result.value === true
    if (!approved && !question.copy) $.ui.toast(CANCELLED)
    return approved
  } catch {
    return question.update ? false : undefined
  } finally {
    if (pending === question) pending = undefined
  }
}

/** A session switch ends a pending consent request or private prompt review. */
export async function dismissReview($: EngineInterface): Promise<void> {
  const question = pending
  if (!question) return
  pending = undefined
  question.accepted = false
  $.ui.invalidate('ui.render')
  await $.ui.close({ id: question.id, value: false }).catch(() => {})
}

export function renderConfirmation($: EngineInterface, e: RenderInput<'Pane'>, colorless = false, language?: Language): RenderElement {
  const els = $.ui.resolve(e)
  const { Box, Text, Button } = els
  const t = (label: string) => tr(language, label)
  const question = pending
  if (!question || e.requestId !== question.id) return <Text dimColor>{t('This request has ended.')}</Text>
  const answer = async (accept: boolean) => {
    if (pending !== question || question.accepted !== undefined) return
    question.accepted = accept
    try {
      await $.ui.close({ id: question.id, value: accept })
    } catch {
      question.accepted = undefined
    }
  }
  const columns = Math.max(1, Math.floor(e.props.bodyColumns || 60))
  const bodyRows = e.props.scroll?.bodyRows ?? 24
  const roomy = bodyRows >= 12
  const showRules = roomy && columns >= 24
  const copy = question.copy
  if (copy) {
    const statusColor = !copy.status ? undefined : /copied|已复制/i.test(copy.status) ? 'success' : 'warning'
    const content = copy.purpose === 'retry' ? <Text wrap="wrap">{question.message}</Text> : fixPreview(els, question.message)
    return <Box flexDirection="column" gap={roomy ? 1 : 0}>
      <Box flexDirection="column">
        <Text color="permission" weight="semibold">{t(copy.purpose === 'retry' ? 'Original prompt' : 'Read-only preview')}</Text>
        <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
          <Button key="close" hotkey="x" label={t('Close')} plain autoFocus onPress={() => answer(false)} />
          <Button key="copy" hotkey="c" label={t(question.action)} plain onPress={async press => {
            if (copy.owner !== await $.session.id()) return answer(false)
            if (pending !== question || question.accepted !== undefined) return
            const result = await $.ui.copy({ text: copy.text, surface: press.surface }).catch(() => null)
            copy.status = t(result?.isCopied ? (copy.purpose === 'retry' ? 'Copied. Close this view and paste to retry.' : 'Instruction copied. No files changed.')
              : 'Clipboard unavailable. Select and copy the text manually.')
            $.ui.invalidate('ui.render')
          }} />
        </Box>
        <Text dimColor={!statusColor} color={statusColor}>{copy.status ?? t(copy.purpose === 'retry' ? 'Review and copy the prompt to retry it in this fork. Nothing is sent automatically.' : 'Read-only preview. Copy the proposed line for manual review.')}</Text>
        {showRules ? <Text dimColor>{horizontalRule(columns, colorless)}</Text> : null}
      </Box>
      {roomy ? <Box flexDirection="column" overflowY="scroll">{content}</Box> : content}
    </Box>
  }
  // Enter must be harmless when a review opens, including paid model calls.
  const fix = question.action === 'Apply fix'
  const headerTone = question.action === 'Remove copy' ? 'error' : fix || question.update ? 'warning' : 'permission'
  const reviewBody = fix ? fixPreview(els, question.message) : <Text wrap="wrap">{question.message}</Text>
  return <Box flexDirection="column" gap={roomy ? 1 : 0}>
    <Box flexDirection="column">
      <Text color={headerTone} weight="semibold">{`${t('Review')} · ${t(question.action)}`}</Text>
      {showRules ? <Text dimColor>{horizontalRule(columns, colorless)}</Text> : null}
    </Box>
    {roomy ? <Box flexDirection="column" overflowY="scroll">{reviewBody}</Box> : reviewBody}
    <Box flexDirection="column">
      {showRules ? <Text dimColor>{horizontalRule(columns, colorless)}</Text> : null}
      <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
        <Button key="cancel" hotkey="n" autoFocus label={t('Cancel')} onPress={() => answer(false)} />
        <Button key="accept" hotkey="y" label={t(question.action)} onPress={() => answer(true)} />
      </Box>
      <Text dimColor>{language === 'zh-CN' ? '按 y 或 Tab 后按 Enter 确认 · Esc/n 取消' : confirmKeys(question.action)}</Text>
    </Box>
  </Box>
}
