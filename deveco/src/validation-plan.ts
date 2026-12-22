import path from 'node:path'
import { z } from 'zod'

export const relativeFile = z.string().min(1).max(512).refine(value =>
  !path.isAbsolute(value) && !/[\\*?\0]/.test(value) &&
  value.split('/').every(part => part !== '' && part !== '.' && part !== '..'))
export const configuration = z.object({
  workspace: z.string().refine(path.isAbsolute),
  node: z.string().refine(path.isAbsolute),
  policy: z.enum(['single', 'all']).default('all'),
  files: z.array(relativeFile).min(1).max(128),
  timeoutMs: z.number().int().min(100).max(60_000).default(10_000),
  suites: z.array(z.object({
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,47}$/),
    path: relativeFile,
    tests: z.number().int().min(1).max(10_000),
    sha256: z.string().regex(/^[a-f0-9]{64}$/)
  }).strict()).min(2).max(8)
}).strict()
