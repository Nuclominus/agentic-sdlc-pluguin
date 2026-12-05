import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Band } from '../types'
import type { Fs } from './run'
import { findRun, formatCost, formatDuration, formatTokens, parseStartArgs, readRun } from './run'

const band = atom({ plugin: 'sdlc-status', key: 'band' } as const, null)
const now = atom({ plugin: 'sdlc-status', key: 'now' } as const, 0)
const isHidden = atom({ plugin: 'sdlc-status', key: 'isHidden' } as const, false)

const POLL_MS = 5000
const SEAL_GRACE_MS = 4000

type Dollar = EngineInterface

const isFinal = (b: Band | null) => b?.run?.outcome === 'sealed' || b?.run?.outcome === 'aborted'

const fsOf = ($: Dollar): Fs => ({
  list: path => $.fs.list(path),
  read: path => $.fs.read(path) as Promise<string>,
})

const elapsedSeconds = (b: Band, nowMs: number): number | null => {
  const run = b.run
  const start = run?.startedAt ?? b.invokedAt
  if (isFinal(b)) {
    if (run?.seconds != null) return run.seconds
    return run?.lastActivity != null ? Math.round((run.lastActivity - start) / 1000) : null
  }
  if (b.isPaused && b.pausedAt !== null) return Math.round((b.pausedAt - start) / 1000)
  return Math.round((nowMs - start) / 1000)
}

const phaseText = (b: Band) => {
  const run = b.run
  if (run?.outcome === 'sealed') return 'done'
  if (run?.outcome === 'aborted') return `aborted at ${run.phase ?? '…'}`
  if (run === null) return b.isPaused ? 'paused' : 'starting'
  const phase = run.phase ?? '…'
  return b.isPaused ? `paused at ${phase}` : phase
}

export const bandLine = (b: Band, nowMs: number) => {
  const run = b.run
  const icon = run?.outcome === 'sealed' ? '✔' : run?.outcome === 'aborted' ? '✖' : b.isPaused ? '⏸' : '▶'
  const approx = run?.isEstimate ? '≈' : ''
  const seconds = elapsedSeconds(b, nowMs)
  const parts = [
    `${icon} ${b.command}`,
    run?.branch ?? '…',
    phaseText(b),
    seconds === null ? null : formatDuration(seconds),
    run?.tokens == null ? null : `${approx}${formatTokens(run.tokens)} tok`,
    run?.costUsd == null ? null : `${approx}${formatCost(run.costUsd)}`,
  ]
  return parts.filter(p => p !== null).join(' · ')
}

const colorOf = (b: Band) => {
  if (b.run?.outcome === 'aborted') return 'error'
  if (b.run?.outcome === 'sealed') return 'success'
  if (b.isPaused) return 'warning'
  return undefined
}

let timer: Timer | null = null
let isBusy = false

function stop() {
  timer?.cancel()
  timer = null
}

async function tick($: Dollar) {
  if (isBusy) return
  isBusy = true
  try {
    const current = await read($, band)
    if (current === null || isFinal(current)) {
      stop()
      return
    }
    const fs = fsOf($)
    const runDir =
      current.runDir ??
      (await findRun(fs, await $.session.cwd(), current.invokedAt, {
        isResume: current.isResume,
        slug: current.slug,
      }))
    const run = runDir === null ? null : await readRun(fs, runDir, current.invokedAt)
    await update($, band, prev =>
      prev === null || prev.invokedAt !== current.invokedAt ? prev : { ...prev, runDir, run },
    )
    const at = await $.clock.now()
    await update($, now, () => at)
    if (isFinal(await read($, band))) stop()
  } finally {
    isBusy = false
  }
}

function start($: Dollar) {
  if (timer !== null) return
  timer = $.clock.every(POLL_MS, () => void tick($))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const current = await read($, band)
    if (current !== null && !isFinal(current) && !current.isPaused) start($)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command?.name === 'sdlc:start') {
      const args = parseStartArgs(e.command.args)
      if (!args.isDryRun) {
        stop()
        const invokedAt = await $.clock.now()
        const fresh: Band = {
          command: `/sdlc:start${args.isResume ? ' --resume' : ''}`,
          invokedAt,
          isResume: args.isResume,
          slug: args.slug,
          runDir: null,
          isPaused: false,
          pausedAt: null,
          run: null,
        }
        await update($, band, () => fresh)
        await update($, isHidden, () => false)
        await update($, now, () => invokedAt)
        start($)
      }
      return next(e)
    }
    const current = await read($, band)
    if (current !== null && current.isPaused && !isFinal(current)) {
      await update($, band, prev => (prev === null ? prev : { ...prev, isPaused: false, pausedAt: null }))
      start($)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    const current = await read($, band)
    if (current === null || isFinal(current) || current.isPaused) return result
    await tick($)
    const settled = await read($, band)
    if (isFinal(settled)) return result
    stop()
    if (settled?.runDir == null) {
      await update($, band, () => null)
      return result
    }
    const pausedAt = await $.clock.now()
    await update($, band, prev => (prev === null || isFinal(prev) ? prev : { ...prev, isPaused: true, pausedAt }))
    // The Stop hook may seal the run just after the turn: look once more.
    $.clock.after(SEAL_GRACE_MS, () => void tick($))
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const current = await read($, band)
    if (e.props.hasSurvey || current === null || (await read($, isHidden))) return next(e)

    const { Box, Button, Text } = $.ui.resolve(e)
    const nowMs = await read($, now)

    return (
      <Box>
        <Text color={colorOf(current)} dimColor={isFinal(current)}>
          {bandLine(current, Math.max(nowMs, current.invokedAt))}{' '}
        </Text>
        <Button key="hide" label="Hide" onPress={() => update($, isHidden, () => true)} />
      </Box>
    )
  })
}
