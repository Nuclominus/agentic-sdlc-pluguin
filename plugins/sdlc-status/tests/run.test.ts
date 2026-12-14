import { describe, expect, test } from 'claude-code/testing'

import type { Entry, Fs } from '../hooks/run'
import {
  findActiveRun,
  isLiveRun,
  findRun,
  formatDuration,
  formatTokens,
  isStartSkill,
  parseStartArgs,
  readRun,
  runDirFromPath,
} from '../hooks/run'

type Tree = Record<string, { text: string; mtimeMs: number }>

const memFs = (files: Tree): Fs => ({
  list: async path => {
    const prefix = `${path.replace(/\/$/, '')}/`
    const out = new Map<string, Entry>()
    for (const [p, f] of Object.entries(files)) {
      if (!p.startsWith(prefix)) continue
      const rest = p.slice(prefix.length)
      const [head, ...tail] = rest.split('/')
      if (head === undefined) continue
      const kind = tail.length === 0 ? 'file' : 'dir'
      const prev = out.get(head)
      out.set(head, { name: head, kind, mtimeMs: kind === 'file' ? f.mtimeMs : 0 })
      if (prev?.kind === 'dir') out.set(head, prev)
    }
    if (out.size === 0) throw new Error(`${path} failed: ENOENT`)
    return [...out.values()]
  },
  read: async path => {
    const f = files[path]
    if (f === undefined) throw new Error(`${path} failed: ENOENT`)
    return f.text
  },
})

const CWD = '/p'
const RUN = `${CWD}/docs/plans/add-billing`
const CK = `${RUN}/.checkpoint`
const T0 = 1_700_000_000_000

const file = (text: unknown, mtimeMs = T0) => ({
  text: typeof text === 'string' ? text : JSON.stringify(text),
  mtimeMs,
})

const RUN_JSON = {
  task_slug: 'add-billing',
  workflow: 'android-feature',
  branch_name: 'feat/add-billing',
  resolved_phases: [
    { name: 'business_analysis', kind: 'plain', aspects: null },
    { name: 'development', kind: 'plain', aspects: ['android'] },
    { name: 'review', kind: 'loop', aspects: null },
    {
      name: 'security+test',
      kind: 'parallel',
      members: [
        { name: 'security', aspects: null },
        { name: 'test', aspects: null },
      ],
    },
    { name: 'documentation', kind: 'plain', aspects: null },
  ],
}

const done = (phase: string, billed: number, cost: number) =>
  file({ phase, status: 'completed', completed_at: 'x', billed_tokens: billed, cost_usd: cost, usage_source: 'transcript' })

describe('readRun', () => {
  test('before _run.json: start time only, no branch or phase', async () => {
    const fs = memFs({ [`${CK}/_started_at`]: file(`${T0 / 1000}\n`) })
    const run = await readRun(fs, RUN, T0 - 1000)
    expect(run.startedAt).toBe(T0)
    expect(run.branch).toBeNull()
    expect(run.phase).toBeNull()
    expect(run.tokens).toBeNull()
    expect(run.outcome).toBe('running')
  })

  test('mid-run: branch, current phase and summed checkpoint usage', async () => {
    const fs = memFs({
      [`${CK}/_started_at`]: file(`${T0 / 1000}`),
      [`${CK}/_run.json`]: file(RUN_JSON),
      [`${CK}/business_analysis.json`]: done('business_analysis', 100_000, 0.5),
      [`${CK}/development-plan-android.json`]: file({ phase: 'development', status: 'approved', completed_at: 'x' }),
    })
    const run = await readRun(fs, RUN, T0 - 1000)
    expect(run.branch).toBe('feat/add-billing')
    expect(run.phase).toBe('development 2/5')
    expect(run.tokens).toBe(100_000)
    expect(run.costUsd).toBe(0.5)
    expect(run.isEstimate).toBe(true)
  })

  test('loop: round number from _loops.json', async () => {
    const fs = memFs({
      [`${CK}/_started_at`]: file(`${T0 / 1000}`),
      [`${CK}/_run.json`]: file(RUN_JSON),
      [`${CK}/business_analysis.json`]: done('business_analysis', 1, 0.1),
      [`${CK}/development-android.json`]: done('development', 2, 0.2),
      [`${CK}/_loops.json`]: file({ run: 'r', rounds: [{ phase: 'review', round: 1 }] }),
    })
    expect((await readRun(fs, RUN, T0 - 1000)).phase).toBe('review ⟳2 3/5')
  })

  test('parallel group: members joined', async () => {
    const fs = memFs({
      [`${CK}/_started_at`]: file(`${T0 / 1000}`),
      [`${CK}/_run.json`]: file(RUN_JSON),
      [`${CK}/business_analysis.json`]: done('business_analysis', 1, 0.1),
      [`${CK}/development-android.json`]: done('development', 2, 0.2),
      [`${CK}/review.json`]: done('review', 3, 0.3),
      [`${CK}/security.json`]: done('security', 4, 0.4),
    })
    expect((await readRun(fs, RUN, T0 - 1000)).phase).toBe('security‖test 4/5')
  })

  test('sealed: totals from _telemetry.json, overhead included', async () => {
    const fs = memFs({
      [`${CK}/_started_at`]: file(`${T0 / 1000}`),
      [`${CK}/_run.json`]: file(RUN_JSON),
      [`${CK}/business_analysis.json`]: done('business_analysis', 1, 0.1),
      [`${CK}/_sealed`]: file({ sealed_at: 'x', by: 'orchestrator', wall_clock_seconds: 900 }),
      [`${RUN}/_telemetry.json`]: file({
        wall_clock_seconds: 1390,
        total_input_tokens: 10,
        total_output_tokens: 20,
        total_cached_input_tokens: 1_000_000,
        total_cache_creation_tokens: 100_000,
        total_cost_usd: 5.2,
        orchestration_overhead: { main_loop: { billed_tokens: 500_000 }, nested_subagents: 0 },
      }),
    })
    const run = await readRun(fs, RUN, T0 - 1000)
    expect(run.outcome).toBe('sealed')
    expect(run.seconds).toBe(1390)
    expect(run.tokens).toBe(1_600_030)
    expect(run.costUsd).toBe(5.2)
    expect(run.isEstimate).toBe(false)
  })

  test('aborted: phase from aborted_at_phase', async () => {
    const fs = memFs({
      [`${CK}/_started_at`]: file(`${T0 / 1000}`),
      [`${CK}/_run.json`]: file(RUN_JSON),
      [`${CK}/business_analysis.json`]: done('business_analysis', 1, 0.1),
      [`${RUN}/_telemetry.json`]: file({ aborted_at_phase: 'development' }, T0 + 60_000),
    })
    const run = await readRun(fs, RUN, T0 - 1000)
    expect(run.outcome).toBe('aborted')
    expect(run.phase).toBe('development')
    expect(run.seconds).toBe(0)
  })

  test('a resume ignores the seal and abort of the attempt it continues', async () => {
    const fs = memFs({
      [`${CK}/_started_at`]: file(`${T0 / 1000}`),
      [`${CK}/_run.json`]: file(RUN_JSON),
      [`${CK}/business_analysis.json`]: done('business_analysis', 1, 0.1),
      [`${CK}/_sealed`]: file({ by: 'orchestrator' }, T0 + 60_000),
      [`${RUN}/_telemetry.json`]: file({ aborted_at_phase: 'development' }, T0 + 60_000),
    })
    const run = await readRun(fs, RUN, T0 + 3_600_000)
    expect(run.outcome).toBe('running')
    expect(run.phase).toBe('development 2/5')
  })

  test('control characters from the run files never reach the band', async () => {
    const fs = memFs({
      [`${CK}/_started_at`]: file(`${T0 / 1000}`),
      [`${CK}/_run.json`]: file({ ...RUN_JSON, branch_name: 'feat/\u001b[2Jx\u0007\u202e' }),
      [`${RUN}/_telemetry.json`]: file({ aborted_at_phase: 'qa\u001b]0;pwn\u0007' }, T0 + 1),
    })
    const run = await readRun(fs, RUN, T0 - 1000)
    expect(run.branch).toBe('feat/[2Jx')
    expect(run.phase).toBe('qa]0;pwn')
  })

  test('garbage files read as unknown, never throw', async () => {
    const fs = memFs({
      [`${CK}/_started_at`]: file('not a number'),
      [`${CK}/_run.json`]: file('{ broken'),
      [`${CK}/qa.json`]: file('[]'),
    })
    const run = await readRun(fs, RUN, T0 - 1000)
    expect(run.startedAt).toBeNull()
    expect(run.branch).toBeNull()
    expect(run.tokens).toBeNull()
  })
})

describe('findRun', () => {
  const tree: Tree = {
    [`${CWD}/docs/plans/_journal.md`]: file('j'),
    [`${CWD}/docs/plans/old/.checkpoint/_started_at`]: file('1', T0 - 3_600_000),
    [`${CWD}/docs/plans/old/.checkpoint/_sealed`]: file('{}', T0 - 3_000_000),
    [`${CWD}/docs/plans/stale/.checkpoint/_started_at`]: file('1', T0 - 7_200_000),
    [`${CWD}/.worktrees/feat-x/docs/plans/new/.checkpoint/_started_at`]: file('1', T0 + 2_000),
  }

  test('a fresh run is the newest with activity since the command, worktrees included', async () => {
    expect(await findRun(memFs(tree), CWD, T0, { isResume: false, slug: null })).toBe(
      `${CWD}/.worktrees/feat-x/docs/plans/new`,
    )
  })

  test('nothing new yet: no run', async () => {
    expect(await findRun(memFs(tree), CWD, T0 + 60_000, { isResume: false, slug: null })).toBeNull()
  })

  test('a resume falls back to the newest unsealed run, or the named slug', async () => {
    const fs = memFs(tree)
    expect(await findRun(fs, CWD, T0 + 60_000, { isResume: true, slug: null })).toBe(
      `${CWD}/.worktrees/feat-x/docs/plans/new`,
    )
    expect(await findRun(fs, CWD, T0 + 60_000, { isResume: true, slug: 'stale' })).toBe(`${CWD}/docs/plans/stale`)
  })
})

describe('findRun, sealed and aborted runs', () => {
  const tree: Tree = {
    [`${CWD}/docs/plans/old/.checkpoint/_started_at`]: file('1', T0 - 3_600_000),
    [`${CWD}/docs/plans/old/.checkpoint/_sealed`]: file('{}', T0 - 1_000),
    [`${CWD}/docs/plans/old/_telemetry.json`]: file({ total_cost_usd: 1 }, T0 - 1_000),
    [`${CWD}/docs/plans/capped/.checkpoint/_started_at`]: file('1', T0 - 7_200_000),
    [`${CWD}/docs/plans/capped/.checkpoint/_sealed`]: file('{}', T0 - 600_000),
    [`${CWD}/docs/plans/capped/_telemetry.json`]: file({ aborted_at_phase: 'qa' }, T0 - 600_000),
  }

  test('a fresh run never takes a run sealed just before the command', async () => {
    expect(await findRun(memFs(tree), CWD, T0, { isResume: false, slug: null })).toBeNull()
  })

  test('a bare resume finds an aborted run even though it is sealed', async () => {
    expect(await findRun(memFs(tree), CWD, T0, { isResume: true, slug: null })).toBe(`${CWD}/docs/plans/capped`)
  })
})

describe('findRun, roots above the session folder', () => {
  const REPO = '/home/me/app'
  const tree: Tree = {
    [`${REPO}/.git/HEAD`]: file('ref'),
    [`${REPO}/.worktrees/fix-a/.git`]: file(`gitdir: ${REPO}/.git/worktrees/fix-a\n`),
    [`${REPO}/.worktrees/fix-a/src/Main.kt`]: file('k'),
    [`${REPO}/.worktrees/refactor-b/docs/plans/refactor-b/.checkpoint/_started_at`]: file('1', T0 + 2_000),
    [`${REPO}/docs/plans/in-root/.checkpoint/_started_at`]: file('1', T0 + 1_000),
    ['/home/me/docs/plans/outside/.checkpoint/_started_at']: file('1', T0 + 9_000),
  }

  test('a session in one worktree sees a run in a sibling worktree', async () => {
    expect(await findRun(memFs(tree), `${REPO}/.worktrees/fix-a`, T0, { isResume: false, slug: null })).toBe(
      `${REPO}/.worktrees/refactor-b/docs/plans/refactor-b`,
    )
  })

  test('a session in a subfolder sees the root run, and nothing above the repository', async () => {
    const fs = memFs(tree)
    expect(await findRun(fs, `${REPO}/src`, T0, { isResume: false, slug: null })).toBe(
      `${REPO}/.worktrees/refactor-b/docs/plans/refactor-b`,
    )
    expect(await findRun(fs, `${REPO}/src`, T0, { isResume: true, slug: 'in-root' })).toBe(`${REPO}/docs/plans/in-root`)
    expect(await findRun(fs, `${REPO}/src`, T0, { isResume: true, slug: 'outside' })).toBeNull()
  })

  test('a worktree pointer with a relative gitdir finds the siblings too', async () => {
    const rel: Tree = { ...tree, [`${REPO}/.worktrees/fix-a/.git`]: file('gitdir: ../../.git/worktrees/fix-a\n') }
    expect(await findRun(memFs(rel), `${REPO}/.worktrees/fix-a`, T0, { isResume: false, slug: null })).toBe(
      `${REPO}/.worktrees/refactor-b/docs/plans/refactor-b`,
    )
  })
})

describe('findRun, the session folder before a sibling worktree', () => {
  const REPO = '/home/me/app'
  const OWN = `${REPO}/.worktrees/fix-a`
  const base: Tree = {
    [`${REPO}/.git/HEAD`]: file('ref'),
    [`${OWN}/.git`]: file(`gitdir: ${REPO}/.git/worktrees/fix-a\n`),
    [`${REPO}/.worktrees/other/docs/plans/other-live/.checkpoint/_started_at`]: file('1', T0 + 3_000),
    [`${REPO}/.worktrees/other/docs/plans/other-live/.checkpoint/development.json`]: file('{}', T0 + 60_000),
  }

  test('a fresh run here wins over a newer one in a sibling', async () => {
    const fs = memFs({ ...base, [`${OWN}/docs/plans/mine/.checkpoint/_started_at`]: file('1', T0 + 1_000) })
    expect(await findRun(fs, OWN, T0, { isResume: false, slug: null })).toBe(`${OWN}/docs/plans/mine`)
  })

  test('a bare resume keeps to its own unsealed run over a live one next door', async () => {
    const fs = memFs({ ...base, [`${OWN}/docs/plans/mine/.checkpoint/_started_at`]: file('1', T0 - 3_600_000) })
    expect(await findRun(fs, OWN, T0, { isResume: true, slug: null })).toBe(`${OWN}/docs/plans/mine`)
  })

  test('a bare resume never takes a stale sibling run; a named one does', async () => {
    const stale: Tree = {
      [`${REPO}/.git/HEAD`]: file('ref'),
      [`${OWN}/.git`]: file(`gitdir: ${REPO}/.git/worktrees/fix-a\n`),
      [`${REPO}/.worktrees/old/docs/plans/abandoned/.checkpoint/_started_at`]: file('1', T0 - 86_400_000),
    }
    const fs = memFs(stale)
    expect(await findRun(fs, OWN, T0, { isResume: true, slug: null })).toBeNull()
    expect(await findRun(fs, OWN, T0, { isResume: true, slug: 'abandoned' })).toBe(
      `${REPO}/.worktrees/old/docs/plans/abandoned`,
    )
  })
})

describe('findRun, no repository marker', () => {
  test('only the session folder is scanned, never the folders above it', async () => {
    const fs = memFs({
      ['/tmp/proj/src/a.txt']: file('x'),
      ['/tmp/docs/plans/planted/.checkpoint/_started_at']: file('1', T0 + 1_000),
    })
    expect(await findRun(fs, '/tmp/proj', T0, { isResume: false, slug: null })).toBeNull()
  })

  test('a submodule .git pointer stops the walk there', async () => {
    const fs = memFs({
      ['/r/.git/HEAD']: file('ref'),
      ['/r/docs/plans/up/.checkpoint/_started_at']: file('1', T0 + 1_000),
      ['/r/sub/.git']: file('gitdir: ../.git/modules/sub'),
      ['/r/sub/src/a.kt']: file('k'),
    })
    expect(await findRun(fs, '/r/sub/src', T0, { isResume: false, slug: null })).toBeNull()
  })
})

describe('findActiveRun, attaching mid-run', () => {
  const REPO = '/home/me/app'
  const OWN = `${REPO}/.worktrees/fix-a`
  const NOW = T0 + 3_600_000
  const WINDOW = 15 * 60_000
  const base: Tree = {
    [`${REPO}/.git/HEAD`]: file('ref'),
    [`${OWN}/.git`]: file(`gitdir: ${REPO}/.git/worktrees/fix-a\n`),
    [`${REPO}/.worktrees/other/docs/plans/next-door/.checkpoint/_started_at`]: file('1', NOW - 60_000),
    [`${REPO}/docs/plans/in-main/.checkpoint/_started_at`]: file('1', NOW - 60_000),
  }

  test('a recently active unsealed run in the own worktree, with its start time', async () => {
    const fs = memFs({
      ...base,
      [`${OWN}/docs/plans/mine/.checkpoint/_started_at`]: file(`${T0 / 1000}`, T0),
      [`${OWN}/docs/plans/mine/.checkpoint/development.json`]: file('{}', NOW - 120_000),
    })
    expect(await findActiveRun(fs, OWN, NOW, WINDOW)).toEqual({ runDir: `${OWN}/docs/plans/mine`, startedAt: T0 })
  })

  test('stale, sealed and aborted runs stay dark, and siblings are never read', async () => {
    const fs = memFs({
      ...base,
      [`${OWN}/docs/plans/stale/.checkpoint/_started_at`]: file('1', NOW - 16 * 60_000),
      [`${OWN}/docs/plans/sealed/.checkpoint/_started_at`]: file('1', NOW - 120_000),
      [`${OWN}/docs/plans/sealed/.checkpoint/_sealed`]: file('{}', NOW - 60_000),
      [`${OWN}/docs/plans/capped/.checkpoint/_started_at`]: file('1', NOW - 120_000),
      [`${OWN}/docs/plans/capped/_telemetry.json`]: file({ aborted_at_phase: 'qa' }, NOW - 60_000),
    })
    expect(await findActiveRun(fs, OWN, NOW, WINDOW)).toBeNull()
  })

  test('isLiveRun: a recent unsealed run only', async () => {
    const fs = memFs({
      ...base,
      [`${OWN}/docs/plans/mine/.checkpoint/_started_at`]: file('1', NOW - 60_000),
      [`${OWN}/docs/plans/stale/.checkpoint/_started_at`]: file('1', NOW - 16 * 60_000),
    })
    expect(await isLiveRun(fs, `${OWN}/docs/plans/mine`, NOW, WINDOW)).toBe(true)
    expect(await isLiveRun(fs, `${OWN}/docs/plans/stale`, NOW, WINDOW)).toBe(false)
    expect(await isLiveRun(fs, `${OWN}/docs/plans/missing`, NOW, WINDOW)).toBe(false)
  })

  test('from the main checkout, runs in .worktrees are siblings', async () => {
    const fs = memFs({ ...base, [`${REPO}/docs/plans/in-main/.checkpoint/_sealed`]: file('{}', NOW) })
    expect(await findActiveRun(fs, REPO, NOW, WINDOW)).toBeNull()
  })
})

describe('runDirFromPath and isStartSkill', () => {
  test('a checkpoint path names its run', () => {
    expect(runDirFromPath('/p/docs/plans/add-billing/.checkpoint/development.json', '/x')).toBe('/p/docs/plans/add-billing')
    expect(runDirFromPath('docs/plans/add-billing/.checkpoint/_run.json', '/p')).toBe('/p/docs/plans/add-billing')
    expect(runDirFromPath(`mkdir -p "/p/docs/plans/add-billing/.checkpoint" && date +%s > x`, '/q')).toBe(
      '/p/docs/plans/add-billing',
    )
    expect(runDirFromPath('cat "$ROOT/docs/plans/add-billing/.checkpoint/_started_at"', '/p')).toBe(
      '/p/docs/plans/add-billing',
    )
    expect(runDirFromPath('/p/src/Main.kt', '/p')).toBeNull()
    expect(runDirFromPath('/p/docs/plans/_journal/.checkpoint/x', '/p')).toBeNull()
  })

  test('the start skill, plain or plugin-qualified', () => {
    expect(isStartSkill('sdlc:start')).toBe(true)
    expect(isStartSkill('/sdlc:start')).toBe(true)
    expect(isStartSkill('agentic-sdlc:sdlc:start')).toBe(true)
    expect(isStartSkill('sdlc:brief')).toBe(false)
    expect(isStartSkill('start')).toBe(false)
  })
})

describe('format', () => {
  test('duration, tokens, args', () => {
    expect(formatDuration(724)).toBe('12m 04s')
    expect(formatDuration(3725)).toBe('1h 02m')
    expect(formatTokens(1_234_567)).toBe('1.2M')
    expect(formatTokens(340_400)).toBe('340k')
    expect(parseStartArgs('"add x" --dry-run')).toEqual({ isDryRun: true, isResume: false, slug: null })
    expect(parseStartArgs('--resume=add-billing')).toEqual({ isDryRun: false, isResume: true, slug: 'add-billing' })
  })
})
