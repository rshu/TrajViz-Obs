import type { LocationRef, OpenCodeClient } from '@opencode/client'
import { Obs } from './rpc.js'
export { cleanupReview, fixReview } from './fix-review.js'

/** Only the window running this apply command can answer, and only once. */
export function listenForFork(client: OpenCodeClient, sessionID: string, runID: string,
                              options: { location?: LocationRef; signal: AbortSignal }, current: () => boolean) {
  const rpc = client.rpc(Obs)
  let claimed = false
  return rpc.events.on('fork', ({ data }) => {
    if (claimed || data.runID !== runID || data.sessionID !== sessionID || options.signal.aborted || !current()) return
    claimed = true
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(12_000)])
    void (async () => {
      const fork = await client.session.fork({ sessionID }, { signal }).catch(() => undefined)
      if (signal.aborted || !current()) return
      const forkID = fork?.fork?.sessionID === sessionID && fork.id !== sessionID ? fork.id : undefined
      await rpc.forked({ requestID: data.requestID, ...(forkID ? { forkID } : {}) }, { ...options, signal })
    })().catch(() => { /* The server expires unanswered requests without applying changes. */ })
  })
}
