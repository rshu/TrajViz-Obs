import { Rpc } from '@opencode/schema/rpc'
import { z } from 'zod'
import type { EmptySnapshot, Snapshot } from './types.js'
import { validateSource, type NativeSource } from './collect.js'
import { USAGE_FEATURES } from './usage-features.js'
import type { LocalUpdateResult } from './shared/local-update.js'
import type { UpdateNotice } from './shared/update-notice.js'

export type ConfirmationSpec = {
  id: string
  title: string
  message: string
  kind?: 'model' | 'install' | 'cleanup'
  confirmLabel?: string
}
export type CommandResult = {
  text: string
  error?: boolean
  snapshot?: Snapshot | EmptySnapshot
  data?: unknown
  url?: string
  preloaded?: boolean
  labelsPreloaded?: boolean
  path?: string
  sessionID?: string
  tab?: string
  confirmation?: ConfirmationSpec
}
export type RunInput = { sessionID: string; args: string; runID: string; surface?: 'desktop' | 'rune' | 'terminal'; useSynced?: boolean; paneSnapshot?: true; prefetchView?: true; confirmationID?: string; model?: { providerID: string; id: string; variant?: string } }
export type JobPoll = { state: 'pending'; progress?: string } | { state: 'finished'; result: CommandResult } | { state: 'expired' }

const interaction = z.strictObject({
  feature: z.enum(USAGE_FEATURES),
  surface: z.enum(['terminal', 'desktop']),
  outcome: z.enum(['success', 'error', 'cancelled', 'empty', 'rejected']),
  durationMs: z.number().int().min(0).max(3_600_000),
})
export type UsageInteraction = z.infer<typeof interaction>

const sessionID = z.string().min(1).max(256)
const snapshot = z.custom<Snapshot | EmptySnapshot>(v => typeof v === 'object' && v !== null)
const result = z.object({
  text: z.string(), error: z.boolean().optional(), snapshot: snapshot.optional(), data: z.unknown().optional(),
  url: z.string().optional(), preloaded: z.boolean().optional(), labelsPreloaded: z.boolean().optional(),
  path: z.string().optional(), sessionID: sessionID.optional(), tab: z.string().optional(),
  confirmation: z.object({
    id: z.string(), title: z.string(), message: z.string(),
    kind: z.enum(['model', 'install', 'cleanup']).optional(),
    confirmLabel: z.string().optional(),
  }).optional(),
})
const runInput = z.object({ sessionID, args: z.string().max(32768), runID: z.string().min(1).max(256), surface: z.enum(['desktop', 'rune', 'terminal']).optional(), useSynced: z.boolean().optional(), paneSnapshot: z.literal(true).optional(), prefetchView: z.literal(true).optional(), confirmationID: z.string().optional(), model: z.object({ providerID: z.string(), id: z.string(), variant: z.string().optional() }).optional() })
const localSource = z.string().min(1).max(8192)
const localResult = z.custom<LocalUpdateResult>(value => {
  if (!value || typeof value !== 'object') return false
  const result = value as LocalUpdateResult
  return typeof result.text === 'string' && ['available', 'current', 'blocked', 'error', 'cancelled', 'updated'].includes(result.state)
})
const updateNotice = z.custom<UpdateNotice>(value => Boolean(value && typeof value === 'object' && typeof (value as UpdateNotice).id === 'string'))

export const Obs = Rpc.define({
  id: 'trajviz-obs',
  methods: {
    updateNotice: { input: z.strictObject({}), output: z.object({ enabled: z.boolean(), notice: updateNotice.optional(), package: z.object({ target: z.string() }).optional() }) },
    localUpdateStatus: { input: z.strictObject({}), output: z.object({ version: z.string(), loadedAt: z.number().int().nonnegative() }) },
    localUpdateCheck: { input: z.strictObject({ sourcePath: localSource }), output: localResult },
    localUpdateStart: { input: z.strictObject({ sourcePath: localSource, token: z.string().uuid(), runID: z.string().uuid() }), output: z.object({ accepted: z.literal(true) }) },
    localUpdatePoll: {
      input: z.strictObject({ sourcePath: localSource, runID: z.string().uuid() }),
      output: z.discriminatedUnion('state', [z.object({ state: z.literal('pending'), progress: z.string().optional() }), z.object({ state: z.literal('finished'), result: localResult }), z.object({ state: z.literal('expired') })]),
    },
    sync: { input: z.object({ source: z.custom<NativeSource>(v => { try { validateSource(v); return true } catch { return false } }), requestID: z.string().uuid().optional() }), output: z.object({ sessionID }) },
    forked: { input: z.strictObject({ requestID: z.string().uuid(), forkID: sessionID.optional() }), output: z.object({}) },
    resolve: { input: z.object({ sessionID, selector: z.string().optional(), captureSessionID: z.string().min(1).max(4096).optional() }), output: z.object({ sessionID, path: z.string().optional() }) },
    run: {
      input: runInput,
      output: result,
    },
    start: { input: runInput, output: z.object({ accepted: z.literal(true) }) },
    poll: {
      input: z.object({ sessionID, runID: z.string().min(1).max(256), confirmationID: z.string().optional() }),
      output: z.discriminatedUnion('state', [z.object({ state: z.literal('pending'), progress: z.string().optional() }), z.object({ state: z.literal('finished'), result }), z.object({ state: z.literal('expired') })]),
    },
    snapshot: { input: z.object({ sessionID, progressID: z.string().uuid().optional(), selector: z.string().optional(), captureSessionID: z.string().min(1).max(4096).optional(), useSynced: z.boolean().optional() }), output: snapshot },
    cancel: { input: z.object({ runID: z.string() }), output: z.object({ cancelled: z.boolean() }) },
    usageStatus: { input: z.strictObject({}), output: z.object({ enabled: z.boolean() }) },
    usageInteraction: { input: interaction, output: z.object({}) },
  },
  events: {
    changed: { schema: z.object({ sessionID }) },
    progress: { schema: z.object({ runID: z.string(), text: z.string() }) },
    capture: { schema: z.object({ requestID: z.string().uuid(), sessionID }) },
    fork: { schema: z.object({ requestID: z.string().uuid(), sessionID, runID: z.string() }) },
  },
})
