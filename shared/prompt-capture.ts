import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

export type PromptObservation = {
  session_id: string
  stage: string
  kind?: string
  correlation?: unknown
  model?: unknown
  data: unknown
}
type Options = {
  adapter: 'pi' | 'claude-code' | 'opencode' | 'deveco'
  bridge: string
  python: () => string | undefined
  hostVersion?: string
}
const MAX_RECORD_BYTES = 4 * 1024 * 1024
const MAX_QUEUE_BYTES = 8 * 1024 * 1024
const MAX_PENDING = 16

/** Pin the live viewer to a host-selected native session, independently of Python .env loading. */
export function promptExplorerArgs(sessionID: string): string[] {
  const root = process.env.TRAJVIZ_OBS_PROMPT_CAPTURE_DIR
  if (process.env.TRAJVIZ_OBS_PROMPT_CAPTURE !== '1' || !root || !path.isAbsolute(root) || root.includes('\0')
    || !sessionID || sessionID.length > 4096 || sessionID.includes('\0')) return []
  return ['--prompt-capture-root', root, '--prompt-session-id', sessionID]
}

/** Local prompt evidence. Independent of product telemetry; never installs a runtime. */
export class PromptCapture {
  private readonly instance = randomUUID()
  private readonly root = process.env.TRAJVIZ_OBS_PROMPT_CAPTURE_DIR
  private sequence = 0
  private queue: string[] = []
  private bytes = 0
  private active?: Promise<void>
  private writing = false
  private child?: ReturnType<typeof spawn>
  private stopped = false
  private accepting = true
  private dropped = 0
  private failed = 0
  private reportedDropped = 0
  private reportedFailed = 0
  private healthDirty = false
  private lastSession?: string
  private closing?: Promise<void>
  constructor(private readonly options: Options) {}
  get enabled(): boolean {
    return !this.stopped && process.env.TRAJVIZ_OBS_PROMPT_CAPTURE === '1'
      && Boolean(this.root && path.isAbsolute(this.root) && !this.root.includes('\0'))
      && this.root === process.env.TRAJVIZ_OBS_PROMPT_CAPTURE_DIR
  }
  record(observation: PromptObservation): void {
    this.enqueue(observation)
  }
  private serialize(observation: PromptObservation): string {
    return JSON.stringify({
      schema_version: 1, adapter: this.options.adapter,
      session_id: observation.session_id, instance_id: this.instance,
      record_id: randomUUID(), sequence: ++this.sequence,
      observed_at: new Date().toISOString(), host_version: this.options.hostVersion,
      stage: observation.stage, kind: observation.kind,
      correlation: observation.correlation, model: observation.model, data: observation.data,
      capture_health: { dropped: this.dropped, failed: this.failed },
    })
  }
  private enqueue(observation: PromptObservation): void {
    if (!this.enabled || !this.accepting) return
    this.lastSession = observation.session_id
    try {
      // Serialize now: SDKs may reuse or change their objects after the hook returns.
      const serialized = this.serialize(observation)
      const size = Buffer.byteLength(serialized)
      if (size > MAX_RECORD_BYTES || this.queue.length + (this.writing ? 1 : 0) >= MAX_PENDING || this.bytes + size > MAX_QUEUE_BYTES) {
        this.dropped++; this.healthDirty = true; this.start(); return
      }
      this.queue.push(serialized); this.bytes += size
      this.healthDirty ||= this.dropped > this.reportedDropped || this.failed > this.reportedFailed
      this.start()
    } catch { this.dropped++; this.healthDirty = true; this.start() }
  }
  private start(): void {
    if (this.active || (!this.queue.length && !this.healthDirty) || !this.enabled) return
    this.active = this.drain().catch(() => { this.failed++ }).finally(() => { this.active = undefined; this.start() })
  }
  private async drain(): Promise<void> {
    while ((this.queue.length || this.healthDirty) && this.enabled) {
      const status = !this.queue.length
      const dropped = this.dropped, failed = this.failed
      if (status) this.healthDirty = false
      const serialized = status
        ? this.serialize({ session_id: this.lastSession!, stage: 'capture.status', data: { dropped, failed } })
        : this.queue.shift()!
      // Reserve one health write after the accepted queue drains. A failed
      // status write must not recursively count as another lost observation.
      if (status) this.bytes += Buffer.byteLength(serialized)
      this.writing = true
      try {
        if (await this.write(serialized)) {
          if (status) {
            this.reportedDropped = dropped; this.reportedFailed = failed
            this.healthDirty = this.dropped > dropped || this.failed > failed
          }
        } else if (!status) { this.failed++; this.healthDirty = true }
      }
      finally { this.bytes = Math.max(0, this.bytes - Buffer.byteLength(serialized)); this.writing = false }
    }
    if (!this.enabled) { this.queue = []; this.bytes = 0 }
  }
  private async write(serialized: string): Promise<boolean> {
    let python: string | undefined
    try { python = this.options.python() } catch { return false }
    if (!python || !path.isAbsolute(python)) return false
      return new Promise<boolean>(resolve => {
        try {
          const child = spawn(python, ['-I', path.join(this.options.bridge, 'prompt_capture.py'), 'write', '--root', this.root!], {
            stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
            env: { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), TRAJVIZ_OBS_PROMPT_CAPTURE: '1' },
          })
          this.child = child
          const timer = setTimeout(() => { child.kill('SIGKILL') }, 3_000)
          timer.unref()
          let done = false
          const finish = (failed: boolean) => {
            if (done) return
            done = true; clearTimeout(timer)
            if (this.child === child) this.child = undefined
            resolve(!failed)
          }
          child.once('error', () => finish(true))
          child.once('close', code => finish(code !== 0))
          child.stdin.on('error', () => {})
          child.stdin.end(serialized)
        } catch { resolve(false) }
      })
  }
  async flush(): Promise<void> {
    this.start()
    while (this.active) await this.active
  }
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.accepting = false
    return this.closing = (async () => {
      let timeout: ReturnType<typeof setTimeout> | undefined
      const drain = async () => {
        this.healthDirty ||= this.dropped > this.reportedDropped || this.failed > this.reportedFailed
        await this.flush()
      }
      try { await Promise.race([drain(), new Promise<void>(resolve => { timeout = setTimeout(resolve, 3_500) })]) }
      finally { clearTimeout(timeout); this.stopped = true; this.queue = []; this.bytes = 0; this.child?.kill('SIGKILL') }
    })()
  }
}
