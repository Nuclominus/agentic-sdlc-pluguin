export type RunSnapshot = {
  startedAt: number | null
  branch: string | null
  phase: string | null
  tokens: number | null
  costUsd: number | null
  isEstimate: boolean
  outcome: 'running' | 'sealed' | 'aborted'
  seconds: number | null
  lastActivity: number | null
}

export type Band = {
  command: string
  invokedAt: number
  isResume: boolean
  slug: string | null
  runDir: string | null
  isPaused: boolean
  pausedAt: number | null
  run: RunSnapshot | null
}

declare module 'claude-code' {
  interface PluginState {
    'sdlc-status': { band: Band | null; now: number; isHidden: boolean }
  }
}
