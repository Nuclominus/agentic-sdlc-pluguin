import { expect, test } from 'claude-code/testing'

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
