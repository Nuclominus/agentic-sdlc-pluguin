import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { describe, expect, mock, test } from 'claude-code/testing'

import type { Band, RunSnapshot } from '../types'
import { bandLine } from '../hooks/register'

const BAND = {
  plugin: 'sdlc-status',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: true,
    maxRows: 10,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 9 },
    view: {},
  },
} as const

type Dollar = Engine

const T0 = 1_700_000_000_000

const run = (over: Partial<RunSnapshot> = {}): RunSnapshot => ({
  startedAt: T0,
  branch: 'feat/add-billing',
  phase: 'development 2/6',
  tokens: 1_234_567,
  costUsd: 3.41,
  isEstimate: true,
  outcome: 'running',
  seconds: null,
  lastActivity: T0,
  ...over,
})

const band = (over: Partial<Band> = {}): Band => ({
  command: '/sdlc:start',
  invokedAt: T0 - 5_000,
  isResume: false,
  slug: null,
  runDir: '/p/docs/plans/add-billing',
  isPaused: false,
  pausedAt: null,
  run: run(),
  ...over,
})

test('the line for each state', () => {
  expect(bandLine(band({ run: null, runDir: null }), T0 + 7_000)).toBe('▶ /sdlc:start · … · starting · 0m 12s')
  expect(bandLine(band(), T0 + 724_000)).toBe(
    '▶ /sdlc:start · feat/add-billing · development 2/6 · 12m 04s · ≈1.2M tok · ≈$3.41',
  )
  expect(bandLine(band({ isPaused: true, pausedAt: T0 + 60_000 }), T0 + 999_000)).toBe(
    '⏸ /sdlc:start · feat/add-billing · paused at development 2/6 · 1m 00s · ≈1.2M tok · ≈$3.41',
  )
  expect(
    bandLine(band({ run: run({ outcome: 'sealed', seconds: 1390, isEstimate: false, phase: null }) }), T0),
  ).toBe('✔ /sdlc:start · feat/add-billing · done · 23m 10s · 1.2M tok · $3.41')
  expect(bandLine(band({ run: run({ outcome: 'aborted', phase: 'qa', seconds: 61 }) }), T0)).toBe(
    '✖ /sdlc:start · feat/add-billing · aborted at qa · 1m 01s · ≈1.2M tok · ≈$3.41',
  )
})

test('the band draws the run on every surface, and Hide clears it', async ($, on) => {
  const seeded: Record<string, unknown> = { band: band(), now: T0 + 724_000 }
  on('state.get', ($, e, next) =>
    e.key in seeded ? { value: { value: seeded[e.key], version: 1 } } : next(e),
  )

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /sdlc:start/ }))?.text).toContain('development 2/6')
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await ui.press({ key: 'hide' })
  expect(await ui.find({ type: 'Text', text: /sdlc:start/ })).toBeUndefined()
  await ui.unmount()
})

test('no run, no row', async $ => {
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /sdlc:start/ })).toBeUndefined()
  await ui.unmount()
})

type Tree = Record<string, { text: string; mtimeMs: number }>

const CWD = '/p'
const RUN = `${CWD}/docs/plans/add-billing`
const CK = `${RUN}/.checkpoint`
const NOW = T0 + 3_600_000

const world = (on: On, tree: Tree, cwd = CWD) => {
  on('session.cwd', () => ({ value: cwd }))
  on('fs.list', (_, e) => {
    const prefix = `${e.path.replace(/\/$/, '')}/`
    const out = new Map<string, { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean }>()
    for (const [p, f] of Object.entries(tree)) {
      if (!p.startsWith(prefix)) continue
      const [head, ...tail] = p.slice(prefix.length).split('/')
      if (head === undefined || out.get(head)?.kind === 'dir') continue
      const kind = tail.length === 0 ? 'file' : 'dir'
      out.set(head, { name: head, kind, size: 0, mtimeMs: kind === 'file' ? f.mtimeMs : 0, isLink: false })
    }
    return { value: [...out.values()] }
  })
  on('fs.read', (_, e) => {
    const f = tree[e.path]
    if (f === undefined) throw new Error(`${e.path} failed: ENOENT`)
    return { value: f.text }
  })
  on('tool.call', () => ({ result: {} }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
}

const liveRun = (startedAt: number, activity: number): Tree => ({
  [`${CWD}/.git/HEAD`]: { text: 'ref', mtimeMs: 0 },
  [`${CK}/_started_at`]: { text: `${startedAt / 1000}`, mtimeMs: startedAt },
  [`${CK}/_run.json`]: { text: JSON.stringify({ branch_name: 'feat/add-billing', resolved_phases: [] }), mtimeMs: activity },
})

const rowOf = async ($: Dollar) => {
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const text = (await ui.find({ type: 'Text', text: /sdlc:start/ }))?.text
  await ui.unmount()
  return text
}

const startSession = ($: Dollar) => $.session.start({ cwd: CWD, surface: 'desktop', isInteractive: true })

const endTurn = ($: Dollar) =>
  $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

describe('arming from the Skill tool', () => {
  test('a Skill-tool sdlc:start arms the band', async ($, on) => {
    mock.clock(on, { now: NOW })
    world(on, liveRun(NOW + 1_000, NOW + 1_000))
    await $.tool.call({ tool: 'Skill', skill: 'sdlc:start', args: '"add billing"' })
    expect(await rowOf($)).toMatch(/^▶ \/sdlc:start · /)
  })

  test('--dry-run through the Skill tool draws nothing', async ($, on) => {
    mock.clock(on, { now: NOW })
    world(on, {})
    await $.tool.call({ tool: 'Skill', skill: 'sdlc:start', args: '"add billing" --dry-run' })
    expect(await rowOf($)).toBeUndefined()
  })

  test('a typed /sdlc:start still arms the band', async ($, on) => {
    mock.clock(on, { now: NOW })
    world(on, {})
    on('prompt.submit', (_, e) => ({ text: e.text }))
    await $.prompt.submit({ text: '/sdlc:start --resume=add-billing', command: { name: 'sdlc:start', args: '--resume=add-billing' }, origin: { kind: 'composer' }, wait: false })
    expect(await rowOf($)).toMatch(/^▶ \/sdlc:start --resume · /)
  })
})

describe('attaching on session.start', () => {
  test('a recently active unsealed run in the session folder', async ($, on) => {
    mock.clock(on, { now: NOW })
    world(on, liveRun(T0, NOW - 60_000))
    await startSession($)
    expect(await rowOf($)).toMatch(/^▶ \/sdlc:start \(attached\) · feat\/add-billing · /)
  })

  test('a stale run, a sealed run and a sibling worktree run stay dark', async ($, on) => {
    mock.clock(on, { now: NOW })
    world(on, {
      ...liveRun(T0, NOW - 20 * 60_000),
      [`${CWD}/docs/plans/sealed/.checkpoint/_started_at`]: { text: '1', mtimeMs: NOW - 60_000 },
      [`${CWD}/docs/plans/sealed/.checkpoint/_sealed`]: { text: '{}', mtimeMs: NOW - 30_000 },
      [`${CWD}/.worktrees/other/docs/plans/next-door/.checkpoint/_started_at`]: { text: '1', mtimeMs: NOW - 60_000 },
    })
    await startSession($)
    expect(await rowOf($)).toBeUndefined()
  })

  test('a reload over a live 0.1.1 band keeps it and polls again', async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const live: Band = {
      command: '/sdlc:start',
      invokedAt: NOW - 120_000,
      isResume: false,
      slug: null,
      runDir: RUN,
      isPaused: false,
      pausedAt: null,
      run: null,
    }
    world(on, liveRun(NOW - 120_000, NOW - 60_000))
    // What 0.1.1 stored stays through the reload: the test holds it as the engine would.
    let stored: { value: unknown; version: number } = { value: live, version: 1 }
    on('state.get', ($, e, next) => (e.key === 'band' ? { value: stored } : next(e)))
    on('state.set', ($, e, next) => {
      if (e.key !== 'band') return next(e)
      if (e.ifVersion !== undefined && e.ifVersion !== stored.version) return { value: { isSet: false, version: stored.version } }
      stored = { value: e.value, version: stored.version + 1 }
      return { value: { isSet: true, version: stored.version } }
    })
    await startSession($)
    await clock.advance(5_000)
    expect(await rowOf($)).toMatch(/^▶ \/sdlc:start · feat\/add-billing · /)
  })
})

describe('attaching on run activity', () => {
  test('an sdlc: subagent attaches to the active run', async ($, on) => {
    mock.clock(on, { now: NOW })
    world(on, liveRun(T0, NOW - 60_000))
    await $.tool.call({ tool: 'Agent', description: 'dev', prompt: 'go', subagent_type: 'sdlc:developer' })
    expect(await rowOf($)).toMatch(/^▶ \/sdlc:start \(attached\) · feat\/add-billing · /)
  })

  test('an sdlc: subagent with no run arms nothing', async ($, on) => {
    mock.clock(on, { now: NOW })
    world(on, { [`${CWD}/.git/HEAD`]: { text: 'ref', mtimeMs: 0 } })
    await $.tool.call({ tool: 'Agent', description: 'ask', prompt: 'q', subagent_type: 'sdlc:project-researcher' })
    expect(await rowOf($)).toBeUndefined()
  })

  test('a write into .checkpoint attaches to that run', async ($, on) => {
    mock.clock(on, { now: NOW })
    world(on, liveRun(T0, NOW - 60_000))
    await $.tool.call({ tool: 'Write', file_path: `${CK}/development.json`, content: '{}' })
    expect(await rowOf($)).toMatch(/^▶ \/sdlc:start \(attached\) · feat\/add-billing · /)
  })
})

describe('activity on runs that are not live', () => {
  test('reading a stale run, or a path with no run, arms nothing', async ($, on) => {
    mock.clock(on, { now: NOW })
    world(on, liveRun(T0, NOW - 20 * 60_000))
    await $.tool.call({ tool: 'Bash', command: `cat ${CK}/_run.json` })
    await $.tool.call({ tool: 'Bash', command: 'cd /elsewhere && cat docs/plans/nope/.checkpoint/_run.json' })
    expect(await rowOf($)).toBeUndefined()
  })

  test('a band waiting for its fresh run is not re-pointed to a stale one', async ($, on) => {
    mock.clock(on, { now: NOW })
    world(on, liveRun(T0, NOW - 20 * 60_000))
    await $.tool.call({ tool: 'Skill', skill: 'sdlc:start', args: '"add search"' })
    await $.tool.call({ tool: 'Bash', command: `cat ${CK}/_run.json` })
    expect(await rowOf($)).toMatch(/^▶ \/sdlc:start · … · starting/)
  })
})

describe('a subagent turn ending', () => {
  test('leaves the running band alone', async ($, on) => {
    mock.clock(on, { now: NOW })
    world(on, liveRun(NOW + 1_000, NOW + 1_000))
    on('turn.complete', () => ({ text: '' }))
    await $.tool.call({ tool: 'Skill', skill: 'sdlc:start', args: '"add billing"' })
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', agentId: 'a1', reason: 'answer' })
    expect(await rowOf($)).toMatch(/^▶ \/sdlc:start · /)
  })
})

describe('a first turn that ends before the run dir exists', () => {
  test('keeps the band paused, then picks the run up', async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const tree: Tree = { [`${CWD}/.git/HEAD`]: { text: 'ref', mtimeMs: 0 } }
    world(on, tree)
    on('turn.complete', () => ({ text: '' }))
    await $.tool.call({ tool: 'Skill', skill: 'sdlc:start', args: '"add billing"' })
    await endTurn($)
    expect(await rowOf($)).toMatch(/^⏸ \/sdlc:start · … · paused/)

    Object.assign(tree, liveRun(NOW + 30_000, NOW + 30_000))
    await clock.advance(30_000)
    await $.tool.call({ tool: 'Bash', command: `date +%s > ${CK}/_started_at` })
    expect(await rowOf($)).toMatch(/^▶ \/sdlc:start · feat\/add-billing · /)
  })

  test('drops the band once nothing turns up in time', async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    world(on, { [`${CWD}/.git/HEAD`]: { text: 'ref', mtimeMs: 0 } })
    on('turn.complete', () => ({ text: '' }))
    await $.tool.call({ tool: 'Skill', skill: 'sdlc:start', args: '"add billing"' })
    await clock.advance(10 * 60_000)
    await endTurn($)
    expect(await rowOf($)).toBeUndefined()
  })
})
