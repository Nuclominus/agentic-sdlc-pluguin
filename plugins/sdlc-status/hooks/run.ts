import type { RunSnapshot } from '../types'

export type Entry = { name: string; kind: 'file' | 'dir' | 'other'; mtimeMs: number }

export type Fs = {
  list: (path: string) => Promise<readonly Entry[]>
  read: (path: string) => Promise<string>
}

type Phase = {
  name: string
  kind: 'plain' | 'loop' | 'parallel'
  aspects?: readonly string[] | null
  members?: readonly { name: string; aspects?: readonly string[] | null }[]
}

type Unit = Record<string, unknown> & { status?: unknown }

const SLACK_MS = 5000

const join = (...parts: string[]) => parts.join('/').replace(/\/+/g, '/')

const tryList = (fs: Fs, path: string) => fs.list(path).catch(() => [] as readonly Entry[])

const tryJson = async (fs: Fs, path: string): Promise<unknown> => {
  try {
    return JSON.parse(await fs.read(path))
  } catch {
    return null
  }
}

const printable = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const parentOf = (path: string) => {
  const cut = path.lastIndexOf('/')
  return cut <= 0 ? null : path.slice(0, cut)
}

const MAX_DEPTH = 32

const levelRoots = async (fs: Fs, dir: string) => {
  const roots = [join(dir, 'docs/plans')]
  for (const e of await tryList(fs, join(dir, '.worktrees'))) {
    if (e.kind !== 'file' && !e.name.startsWith('.')) roots.push(join(dir, '.worktrees', e.name, 'docs/plans'))
  }
  return roots
}

const resolvePath = (base: string, rel: string) => {
  const out: string[] = []
  for (const part of `${base}/${rel}`.split('/')) {
    if (part === '..') out.pop()
    else if (part !== '' && part !== '.') out.push(part)
  }
  return `/${out.join('/')}`
}

// A worktree's .git file points into <main>/.git/worktrees/<name>; the main checkout holds its siblings.
const mainCheckoutOf = async (fs: Fs, worktree: string): Promise<string | null> => {
  const text = await fs.read(join(worktree, '.git')).catch(() => '')
  const target = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1]
  if (target === undefined) return null
  const gitdir = target.startsWith('/') ? resolvePath('/', target) : resolvePath(worktree, target)
  return /^(\/.*)\/\.git\/worktrees\/[^/]+$/.exec(gitdir)?.[1] ?? null
}

export type Roots = { near: string[]; far: string[] }

const walkUp = async (fs: Fs, cwd: string) => {
  const start = cwd.replace(/\/+$/, '')
  const chain: string[] = []
  let dir: string | null = start
  for (let depth = 0; dir !== null && dir !== '' && depth < MAX_DEPTH; depth++) {
    chain.push(dir)
    const git = (await tryList(fs, dir)).find(e => e.name === '.git')
    if (git !== undefined) return { chain, root: dir, git }
    dir = parentOf(dir)
  }
  return { chain: [start], root: null, git: undefined }
}

export const runRoots = async (fs: Fs, cwd: string): Promise<Roots> => {
  const { chain, root, git } = await walkUp(fs, cwd)
  const near = [...new Set((await Promise.all(chain.map(d => levelRoots(fs, d)))).flat())]
  if (root === null || git === undefined) return { near, far: [] }
  const main = git.kind === 'file' ? await mainCheckoutOf(fs, root) : null
  const far = main === null ? [] : (await levelRoots(fs, main)).filter(r => !near.includes(r))
  return { near, far }
}

// Attaching mid-run reads only the session's own worktree: a sibling's run may be another session's.
export const ownRoots = async (fs: Fs, cwd: string): Promise<string[]> =>
  (await walkUp(fs, cwd)).chain.map(d => join(d, 'docs/plans'))

type Candidate = { dir: string; startedMtime: number; activity: number; isSealed: boolean; isResumable: boolean }

const isAborted = (tel: unknown) =>
  isRecord(tel) && typeof tel.aborted_at_phase === 'string' && tel.aborted_at_phase !== ''

const candidate = async (fs: Fs, dir: string, isResume: boolean): Promise<Candidate | null> => {
  const entries = await tryList(fs, join(dir, '.checkpoint'))
  const started = entries.find(e => e.name === '_started_at')
  if (started === undefined) return null
  const activity = Math.max(...entries.map(e => e.mtimeMs))
  const isSealed = entries.some(e => e.name === '_sealed')
  const isResumable = !isSealed || (isResume && isAborted(await tryJson(fs, join(dir, '_telemetry.json'))))
  return { dir, startedMtime: started.mtimeMs, activity, isSealed, isResumable }
}

const scan = async (fs: Fs, roots: readonly string[], resume: { isResume: boolean; slug: string | null }) => {
  const found: Candidate[] = []
  for (const root of roots) {
    for (const e of await tryList(fs, root)) {
      if (e.kind === 'file' || e.name.startsWith('_') || e.name.startsWith('.')) continue
      if (resume.slug !== null && e.name !== resume.slug) continue
      const c = await candidate(fs, join(root, e.name), resume.isResume)
      if (c) found.push(c)
    }
  }
  return found
}

// Runs under the session's own folders win over a sibling worktree's, which may belong to another session.
export const findRun = async (
  fs: Fs,
  cwd: string,
  sinceMs: number,
  resume: { isResume: boolean; slug: string | null },
): Promise<string | null> => {
  const roots = await runRoots(fs, cwd)
  const near = await scan(fs, roots.near, resume)
  const far = await scan(fs, roots.far, resume)
  const newest = (cs: Candidate[]) => cs.sort((a, b) => b.activity - a.activity)[0]?.dir ?? null
  if (!resume.isResume) {
    const isFresh = (c: Candidate) => c.startedMtime >= sinceMs - SLACK_MS
    return newest(near.filter(isFresh)) ?? newest(far.filter(isFresh))
  }
  const isRecent = (c: Candidate) => c.activity >= sinceMs - SLACK_MS
  const nearActive = near.filter(c => c.isResumable)
  const farActive = far.filter(c => c.isResumable)
  return (
    newest(nearActive.filter(isRecent)) ??
    newest(nearActive) ??
    newest(farActive.filter(isRecent)) ??
    (resume.slug === null ? null : newest(farActive))
  )
}

export const readStartedAt = async (fs: Fs, runDir: string): Promise<number | null> => {
  const raw = await fs.read(join(runDir, '.checkpoint', '_started_at')).catch(() => '')
  const sec = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(sec) ? sec * 1000 : null
}

export type ActiveRun = { runDir: string; startedAt: number | null }

const isLive = async (fs: Fs, c: Candidate, nowMs: number, maxAgeMs: number) =>
  !c.isSealed && c.activity >= nowMs - maxAgeMs && !isAborted(await tryJson(fs, join(c.dir, '_telemetry.json')))

export const isLiveRun = async (fs: Fs, runDir: string, nowMs: number, maxAgeMs: number) => {
  const c = await candidate(fs, runDir, false)
  return c !== null && (await isLive(fs, c, nowMs, maxAgeMs))
}

export const findActiveRun = async (fs: Fs, cwd: string, nowMs: number, maxAgeMs: number): Promise<ActiveRun | null> => {
  const found = await scan(fs, await ownRoots(fs, cwd), { isResume: false, slug: null })
  const live: Candidate[] = []
  for (const c of found) if (await isLive(fs, c, nowMs, maxAgeMs)) live.push(c)
  const newest = live.sort((a, b) => b.activity - a.activity)[0]
  return newest === undefined ? null : { runDir: newest.dir, startedAt: await readStartedAt(fs, newest.dir) }
}

const CHECKPOINT_PATH = /((?:[^\s'"`]*\/)?docs\/plans\/([^/\s'"`]+))\/\.checkpoint(?:[/\s'"`]|$)/

export const runDirFromPath = (text: string, cwd: string): string | null => {
  if (!text.includes('.checkpoint')) return null
  const m = CHECKPOINT_PATH.exec(text)
  if (m === null || m[1] === undefined || m[2] === undefined || m[2].startsWith('_') || m[2].startsWith('.')) return null
  const path = m[1]
  if (path.startsWith('/') && !path.includes('$')) return resolvePath('/', path)
  const rel = path.includes('$') ? `docs/plans/${m[2]}` : path
  return resolvePath(cwd, rel)
}

export const isStartSkill = (name: string) => {
  const bare = name.replace(/^\//, '')
  return bare === 'sdlc:start' || bare.endsWith(':sdlc:start')
}

const DONE = new Set(['completed', 'skipped'])
const isDone = (u: Unit | undefined) => u !== undefined && typeof u.status === 'string' && DONE.has(u.status)
const unitId = (phase: string, aspect: string) => `${phase}-${aspect}`

const plainDone = (p: { name: string; aspects?: readonly string[] | null }, units: Map<string, Unit>) =>
  p.aspects == null
    ? isDone(units.get(p.name))
    : p.aspects.length > 0 && p.aspects.every(a => isDone(units.get(unitId(p.name, a))))

// Mirrors plugins/sdlc/tools/run/reentry.mjs phaseDone: one definition of "done".
const phaseDone = (p: Phase, units: Map<string, Unit>) => {
  if (p.kind === 'loop') return isDone(units.get(p.name))
  if (p.kind === 'parallel') {
    const members = p.members ?? []
    return members.length > 0 && members.every(m => plainDone(m, units))
  }
  return plainDone(p, units)
}

const isPhase = (v: unknown): v is Phase =>
  isRecord(v) && typeof v.name === 'string' && (v.kind === 'plain' || v.kind === 'loop' || v.kind === 'parallel')

const roundsOf = (loops: unknown, names: readonly string[]) => {
  if (!isRecord(loops) || !Array.isArray(loops.rounds)) return 0
  return loops.rounds.filter(r => isRecord(r) && typeof r.phase === 'string' && names.includes(r.phase)).length
}

export const phaseLabel = (phases: readonly Phase[], units: Map<string, Unit>, loops: unknown): string => {
  const idx = phases.findIndex(p => !phaseDone(p, units))
  if (idx === -1) return 'finishing'
  const p = phases[idx]
  if (p === undefined) return 'finishing'
  const names = p.kind === 'parallel' ? (p.members ?? []).map(m => m.name) : [p.name]
  const rounds = roundsOf(loops, names)
  const loop = rounds > 0 ? ` ⟳${rounds + 1}` : ''
  return `${names.join('‖')}${loop} ${idx + 1}/${phases.length}`
}

const unitTokens = (u: Unit): number | null => {
  const billed = num(u.billed_tokens)
  if (billed !== null) return billed
  const parts = ['input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_creation_tokens'].map(k => num(u[k]))
  if (parts.some(v => v !== null)) return parts.reduce<number>((a, v) => a + (v ?? 0), 0)
  return num(u.subagent_tokens)
}

const sumOrNull = (values: (number | null)[]) => {
  const present = values.filter((v): v is number => v !== null)
  return present.length === 0 ? null : present.reduce((a, v) => a + v, 0)
}

const telemetryTotals = (tel: Record<string, unknown>) => {
  const keys = ['total_input_tokens', 'total_output_tokens', 'total_cached_input_tokens', 'total_cache_creation_tokens']
  const phase = sumOrNull(keys.map(k => num(tel[k])))
  const overhead = isRecord(tel.orchestration_overhead) ? tel.orchestration_overhead : {}
  const extra = ['main_loop', 'nested_subagents'].map(k => {
    const bucket = overhead[k]
    return isRecord(bucket) ? num(bucket.billed_tokens) : null
  })
  return {
    tokens: phase === null ? null : phase + (sumOrNull(extra) ?? 0),
    costUsd: num(tel.total_cost_usd),
  }
}

// A seal or telemetry older than the command belongs to an earlier attempt that --resume continues.
export const readRun = async (fs: Fs, runDir: string, sinceMs: number): Promise<RunSnapshot> => {
  const ckpt = join(runDir, '.checkpoint')
  const entries = await tryList(fs, ckpt)
  const names = new Set(entries.map(e => e.name))
  const isCurrent = (e: Entry | undefined) => e !== undefined && e.mtimeMs >= sinceMs - SLACK_MS
  const lastActivity = entries.length === 0 ? null : Math.max(...entries.map(e => e.mtimeMs))

  const startedAt = names.has('_started_at') ? await readStartedAt(fs, runDir) : null

  const run = names.has('_run.json') ? await tryJson(fs, join(ckpt, '_run.json')) : null
  const branch = isRecord(run) && typeof run.branch_name === 'string' && printable(run.branch_name) !== '' ? printable(run.branch_name) : null
  const phases = isRecord(run) && Array.isArray(run.resolved_phases) ? run.resolved_phases.filter(isPhase) : []

  const units = new Map<string, Unit>()
  for (const e of entries) {
    if (!e.name.endsWith('.json') || e.name.startsWith('_')) continue
    const data = await tryJson(fs, join(ckpt, e.name))
    if (isRecord(data)) units.set(e.name.slice(0, -'.json'.length), data)
  }
  const loops = names.has('_loops.json') ? await tryJson(fs, join(ckpt, '_loops.json')) : null

  const liveTokens = sumOrNull([...units.values()].map(unitTokens))
  const liveCost = sumOrNull([...units.values()].map(u => num(u.cost_usd)))
  const phase = phases.length > 0 ? printable(phaseLabel(phases, units, loops)) : null

  const live: RunSnapshot = {
    startedAt,
    branch,
    phase,
    tokens: liveTokens,
    costUsd: liveCost,
    isEstimate: true,
    outcome: 'running',
    seconds: null,
    lastActivity,
  }

  const telEntry = (await tryList(fs, runDir)).find(e => e.name === '_telemetry.json')
  const tel = isCurrent(telEntry) ? await tryJson(fs, join(runDir, '_telemetry.json')) : null
  if (isRecord(tel) && isAborted(tel) && typeof tel.aborted_at_phase === 'string') {
    const seconds =
      num(tel.wall_clock_seconds) ??
      (startedAt !== null && lastActivity !== null ? Math.max(0, Math.round((lastActivity - startedAt) / 1000)) : null)
    return { ...live, phase: printable(tel.aborted_at_phase), outcome: 'aborted', seconds }
  }

  if (!isCurrent(entries.find(e => e.name === '_sealed'))) return live

  const sealed = await tryJson(fs, join(ckpt, '_sealed'))
  const totals = isRecord(tel) ? telemetryTotals(tel) : { tokens: null, costUsd: null }
  const seconds =
    (isRecord(tel) ? num(tel.wall_clock_seconds) : null) ?? (isRecord(sealed) ? num(sealed.wall_clock_seconds) : null)
  return {
    ...live,
    phase: null,
    tokens: totals.tokens ?? liveTokens,
    costUsd: totals.costUsd ?? liveCost,
    isEstimate: totals.tokens === null,
    outcome: 'sealed',
    seconds,
  }
}

export const formatDuration = (totalSeconds: number) => {
  const s = Math.max(0, Math.floor(totalSeconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const pad = (n: number) => String(n).padStart(2, '0')
  if (h > 0) return `${h}h ${pad(m)}m`
  return `${m}m ${pad(s % 60)}s`
}

export const formatTokens = (n: number) => {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(n)
}

export const formatCost = (usd: number) => `$${usd.toFixed(2)}`

export const parseStartArgs = (args: string) => {
  const isDryRun = /(^|\s)--dry-run(\s|=|$)/.test(args)
  const m = /(^|\s)--resume(?:=(\S+))?(\s|$)/.exec(args)
  return { isDryRun, isResume: m !== null, slug: m?.[2] ?? null }
}
