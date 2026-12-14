import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Band } from '../types'
import type { Fs } from './run'
import {
  findActiveRun,
  findRun,
  formatCost,
  formatDuration,
  formatTokens,
  isLiveRun,
  isStartSkill,
  parseStartArgs,
  readRun,
  readStartedAt,
  runDirFromPath,
} from './run'

const band = atom({ plugin: 'sdlc-status', key: 'band' } as const, null)
const now = atom({ plugin: 'sdlc-status', key: 'now' } as const, 0)
const isHidden = atom({ plugin: 'sdlc-status', key: 'isHidden' } as const, false)

const POLL_MS = 5000
const SEAL_GRACE_MS = 4000
const ATTACH_RECENT_MS = 15 * 60_000
const RUN_WAIT_MS = 10 * 60_000
const ATTACHED = '/sdlc:start (attached)'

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
    const at = await $.clock.now()
    const isGivenUp = runDir === null && at - current.invokedAt >= RUN_WAIT_MS
    await update($, band, prev =>
      prev === null || prev.invokedAt !== current.invokedAt ? prev : isGivenUp ? null : { ...prev, runDir, run },
    )
    await update($, now, () => at)
    const settled = await read($, band)
    if (settled === null || isFinal(settled)) stop()
  } finally {
    isBusy = false
  }
}

function start($: Dollar) {
  if (timer !== null) return
  timer = $.clock.every(POLL_MS, () => void tick($))
}

type Arming = { command: string; invokedAt: number; isResume: boolean; slug: string | null; runDir: string | null }

async function arm($: Dollar, a: Arming) {
  stop()
  const fresh: Band = { ...a, isPaused: false, pausedAt: null, run: null }
  await update($, band, () => fresh)
  await update($, isHidden, () => false)
  await update($, now, () => a.invokedAt)
  start($)
  if (a.runDir !== null) await tick($)
}

async function armFromStart($: Dollar, rawArgs: string) {
  const args = parseStartArgs(rawArgs)
  if (args.isDryRun) return
  await arm($, {
    command: `/sdlc:start${args.isResume ? ' --resume' : ''}`,
    invokedAt: await $.clock.now(),
    isResume: args.isResume,
    slug: args.slug,
    runDir: null,
  })
}

async function attach($: Dollar, runDir: string, startedAt: number | null) {
  const current = await read($, band)
  if (current !== null && !isFinal(current) && (current.runDir === null || current.runDir === runDir)) {
    if (current.runDir === null || current.isPaused) {
      await update($, band, prev =>
        prev === null || prev.invokedAt !== current.invokedAt ? prev : { ...prev, runDir, isPaused: false, pausedAt: null },
      )
      start($)
      await tick($)
    }
    return
  }
  if (current !== null && !isFinal(current) && !current.isPaused) return
  if (current !== null && isFinal(current) && current.runDir === runDir) return
  await arm($, {
    command: ATTACHED,
    invokedAt: startedAt ?? (await $.clock.now()),
    isResume: false,
    slug: null,
    runDir,
  })
}

async function attachActive($: Dollar) {
  const found = await findActiveRun(fsOf($), await $.session.cwd(), await $.clock.now(), ATTACH_RECENT_MS)
  if (found !== null) await attach($, found.runDir, found.startedAt)
}

const activityOf = (e: Record<string, unknown>): { kind: 'agent' } | { kind: 'path'; text: string } | null => {
  if (e.tool === 'Agent') return typeof e.subagent_type === 'string' && e.subagent_type.startsWith('sdlc:') ? { kind: 'agent' } : null
  const text = e.tool === 'Bash' ? e.command : e.tool === 'Write' || e.tool === 'Edit' ? e.file_path : null
  return typeof text === 'string' && text.includes('.checkpoint') ? { kind: 'path', text } : null
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    const current = await read($, band)
    if (current !== null && !isFinal(current)) {
      if (!current.isPaused) start($)
      return result
    }
    await attachActive($)
    return result
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    if (e.command?.name === 'sdlc:start') {
      await armFromStart($, e.command.args)
      return next(e)
    }
    const current = await read($, band)
    if (current !== null && current.isPaused && !isFinal(current)) {
      await update($, band, prev => (prev === null ? prev : { ...prev, isPaused: false, pausedAt: null }))
      start($)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    if (typeof e.skill === 'string' && isStartSkill(e.skill)) await armFromStart($, typeof e.args === 'string' ? e.args : '')
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const activity = activityOf(e)
    if (activity === null) return next(e)
    const isIdle = async () => {
      const current = await read($, band)
      return current === null || isFinal(current) || current.isPaused || current.runDir === null
    }
    if (activity.kind === 'agent') {
      // A subagent runs for minutes: attach while it works, not after.
      const attaching = isIdle().then(idle => (idle ? attachActive($) : undefined)).catch(() => undefined)
      const result = await next(e)
      await attaching
      return result
    }
    const result = await next(e)
    if (await isIdle()) {
      const fs = fsOf($)
      const runDir = runDirFromPath(activity.text, await $.session.cwd())
      if (runDir !== null && (await isLiveRun(fs, runDir, await $.clock.now(), ATTACH_RECENT_MS))) {
        await attach($, runDir, await readStartedAt(fs, runDir))
      }
    }
    return result
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    const current = await read($, band)
    if (current === null || isFinal(current) || current.isPaused) return result
    await tick($)
    const settled = await read($, band)
    if (settled === null || isFinal(settled)) return result
    stop()
    const pausedAt = await $.clock.now()
    if (settled.runDir === null && pausedAt - settled.invokedAt >= RUN_WAIT_MS) {
      await update($, band, () => null)
      return result
    }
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
