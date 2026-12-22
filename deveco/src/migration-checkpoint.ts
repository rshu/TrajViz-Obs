import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export type Status = 'blocked' | 'failed' | 'incomplete' | 'review' | 'passed'
export type Phase = 'preflight' | 'implementation' | 'review'
export type Observation = {
  runId: string
  workspace: string
  phase: Phase
  revision: string
  status: Status
  evidence: {
    environment: Status
    platform: Status | 'not_requested'
    precheck: Status | 'not_run'
    tests: Status | 'not_run'
    details: object
  }
}
export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const schema = 'trajviz.migration.v1'
const phases = ['preflight', 'implementation', 'review']
const states = ['blocked', 'failed', 'incomplete', 'review', 'passed']
const eventId = (event: Observation) => hash(JSON.stringify(event))
type RecordFile = { schema: string, observed: string, event: Observation, final_gate: 'pending' }

// Never append prose to a model-authored report. Rebuild the index from private host records.
// Rows are independent observations. An earlier pass cannot complete a later phase or revision.
function manifest(records: RecordFile[]) {
  const rows = records.map(({ observed, event: e }) => {
    const { environment, platform, precheck, tests } = e.evidence
    return '| ' + [observed, e.phase, e.revision.slice(0, 12), environment, platform, precheck,
      tests, e.status, '[Receipt](' + eventId(e) + '.json)'].join(' | ') + ' |'
  })
  return [
    '# Migration checks', '', '**Final approval remains pending.** Each row covers only the checks requested for that phase.',
    'Skipped checks provide no evidence. Signing, deployment and device acceptance are separate.', '',
    '| First observed (UTC) | Phase | Revision | Setup | API requests | Static checks | Tests | Phase result | Evidence |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |', ...rows, ''
  ].join('\n')
}

async function atomicWrite(dir: string, name: string, content: string) {
  const temp = path.join(dir, '.' + randomUUID())
  await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
  try {
    await rename(temp, path.join(dir, name))
  } catch (error) {
    await unlink(temp)
    throw error
  }
}

async function readRecord(dir: string, file: string, scope: Observation): Promise<RecordFile> {
  const source = path.join(dir, file)
  const stat = await lstat(source)
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid checkpoint file')
  const row = JSON.parse(await readFile(source, 'utf8')) as RecordFile
  const e = row.event
  if (row.schema !== schema || row.final_gate !== 'pending' || new Date(row.observed).toISOString() !== row.observed ||
      e.runId !== scope.runId || e.workspace !== scope.workspace || !phases.includes(e.phase) ||
      !/^[a-f0-9]{64}$/.test(e.revision) || !states.includes(e.status) || eventId(e) + '.json' !== file ||
      !states.includes(e.evidence.environment) || ![...states, 'not_requested'].includes(e.evidence.platform) ||
      ![e.evidence.precheck, e.evidence.tests].every(v => [...states, 'not_run'].includes(v)))
    throw new Error('Invalid checkpoint contents or unrelated workspace')
  return row
}

export async function checkpoint(output: string, event: Observation) {
  const dir = path.join(output, event.runId)
  if (await realpath(output) !== output || hash(dir) === event.workspace)
    throw new Error('Invalid checkpoint location')
  try {
    await mkdir(dir, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  if (await realpath(dir) !== dir || (await lstat(dir)).mode & 0o077)
    throw new Error('Use a private checkpoint directory')
  const lock = path.join(dir, '.writing')
  await mkdir(lock, { mode: 0o700 })
  try {
    const entries = await readdir(dir)
    if (entries.some(name => name !== '.writing' && name !== 'pipeline-manifest.md' && !name.endsWith('.json')))
      throw new Error('Use a dedicated checkpoint directory')
    const files = entries.filter(name => name.endsWith('.json'))
    if (files.length > 1000 || files.some(file => !/^[0-9a-f]{64}\.json$/.test(file)))
      throw new Error('Unexpected checkpoint history')
    const records: RecordFile[] = []
    for (const file of files) records.push(await readRecord(dir, file, event))
    const sortRecords = () => records.sort((a, b) =>
      a.observed.localeCompare(b.observed) || eventId(a.event).localeCompare(eventId(b.event)))
    sortRecords()
    const index = path.join(dir, 'pipeline-manifest.md')
    if (entries.includes('pipeline-manifest.md')) {
      const stat = await lstat(index)
      if (!stat.isFile() || stat.size > 1024 * 1024 || !records.length)
        throw new Error('Unexpected checkpoint manifest')
      const previous = await readFile(index, 'utf8')
      const expected = manifest(records)
      // Permit a previously interrupted index update only if it is a complete earlier index.
      if (previous !== expected && (!previous.endsWith(' |\n') || !expected.startsWith(previous)))
        throw new Error('Checkpoint manifest changed outside the recorder')
    }
    const id = eventId(event)
    if (!files.includes(id + '.json')) {
      if (files.length === 1000) throw new Error('Checkpoint limit reached')
      const row: RecordFile = { schema, observed: new Date().toISOString(), event, final_gate: 'pending' }
      const json = JSON.stringify(row, null, 2) + '\n'
      if (Buffer.byteLength(json) > 1024 * 1024) throw new Error('Checkpoint too large')
      await atomicWrite(dir, id + '.json', json)
      records.push(row)
    }
    sortRecords()
    // Replaying after an interrupted index write also repairs a missing manifest.
    await atomicWrite(dir, 'pipeline-manifest.md', manifest(records))
    return id
  } finally {
    await rmdir(lock)
  }
}
