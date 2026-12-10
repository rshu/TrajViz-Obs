#!/usr/bin/env bun
import { createInterface } from 'node:readline/promises'
import { LocalCheckoutUpdater } from '../../shared/local-update.ts'

const usage = 'Usage: bun deveco/scripts/update.mjs [--check]'
const args = process.argv.slice(2)
const checkOnly = args.length === 1 && args[0] === '--check'
if (args.length === 1 && args[0] === '--help') {
  console.log(usage)
} else if (args.length && !checkOnly) {
  console.error(usage)
  process.exitCode = 2
} else if (!checkOnly && (!process.stdin.isTTY || !process.stdout.isTTY)) {
  console.error('Applying an Obs update requires an interactive terminal. Use --check for a read-only check.')
  process.exitCode = 2
} else {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.on('SIGINT', cancel)
  try {
    const updater = new LocalCheckoutUpdater({ adapter: 'deveco', entryURL: import.meta.url })
    const result = await updater.check(controller.signal)
    console.log(result.text)
    if (result.state === 'cancelled') process.exitCode = 130
    else if (result.state === 'blocked' || result.state === 'error') process.exitCode = 1
    else if (!checkOnly && result.plan) {
      for (const [index, step] of result.plan.steps.entries()) console.log(`${index + 1}. ${step}`)
      const terminal = createInterface({ input: process.stdin, output: process.stdout })
      terminal.on('SIGINT', cancel)
      terminal.once('close', cancel)
      let answer
      try {
        answer = await terminal.question('Finish work in DevEco Code before updating. Update this checkout? [y/N] ', { signal: controller.signal })
      } finally {
        terminal.off('close', cancel)
        terminal.close()
      }
      if (!/^y(?:es)?$/i.test(answer.trim())) console.log('Update cancelled. The checkout is unchanged.')
      else {
        let previous
        const updated = await updater.apply(result.plan.token, { signal: controller.signal, progress(message) {
          if (message !== previous) console.log(message)
          previous = message
        } })
        console.log(updated.text)
        if (updated.state !== 'updated' && updated.state !== 'current') process.exitCode = updated.state === 'cancelled' ? 130 : 1
      }
    }
  } catch (error) {
    if (controller.signal.aborted) {
      console.error('Update cancelled.')
      process.exitCode = 130
    } else {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  } finally {
    process.off('SIGINT', cancel)
  }
}
