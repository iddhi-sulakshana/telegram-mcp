import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { ReleaseInfo } from './release'

// Small files in the daemon's folder that the installer (writes progress, holds the lock) and the
// daemon (reads progress, keeps the check state) share. All are owner-only and replaced atomically.

export type UpdatePhase = 'checking' | 'downloading' | 'verifying' | 'installing' | 'restarting' | 'done' | 'failed'

/** update.json: how the update the installer is running (or last ran) is going. */
export interface UpdateProgress {
  from: string
  to: string
  phase: UpdatePhase
  message: string
  startedAt: string
  finishedAt: string | null
  /** Whether the person has been told how it ended, so a restarted app doesn't say it twice. */
  shown: boolean
}

/** update-check.json: what the daemon's last look at GitHub found, and which version it already announced. */
export interface CheckState {
  checkedAt: string | null
  latest: ReleaseInfo | null
  announced: string | null
}

// These files are ours, so the checks only keep a damaged or older one from crashing whoever reads it.
const ProgressSchema: z.ZodType<UpdateProgress> = z.object({
  from: z.string(),
  to: z.string(),
  phase: z.enum(['checking', 'downloading', 'verifying', 'installing', 'restarting', 'done', 'failed']),
  message: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  shown: z.boolean(),
})

const ReleaseSchema: z.ZodType<ReleaseInfo> = z.object({
  version: z.string(),
  tag: z.string(),
  notesUrl: z.string(),
  publishedAt: z.string(),
  assets: z.array(z.object({ name: z.string(), url: z.string(), size: z.number().nonnegative() })),
})

const CheckSchema: z.ZodType<CheckState> = z.object({
  checkedAt: z.string().nullable().default(null),
  latest: ReleaseSchema.nullable().default(null),
  announced: z.string().nullable().default(null),
})

const PROGRESS = 'update.json'
const CHECK = 'update-check.json'
const LOCK = 'update.lock'

/** The file's parsed content, or null when it is missing, not JSON, or not the shape `schema` asks for. Never throws. */
function readJson<T>(home: string, name: string, schema: z.ZodType<T>): T | null {
  try {
    const r = schema.safeParse(JSON.parse(readFileSync(join(home, name), 'utf8')))
    return r.success ? r.data : null
  } catch {
    return null
  }
}

/** Writes to a temp file and renames it over the real one, so a reader never sees half a file. */
function writeJson(home: string, name: string, value: unknown): void {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = join(home, name)
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, path)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
}

export function readProgress(home: string): UpdateProgress | null {
  return readJson(home, PROGRESS, ProgressSchema)
}

export function writeProgress(home: string, p: UpdateProgress): void {
  writeJson(home, PROGRESS, p)
}

export function readCheckState(home: string): CheckState {
  return readJson(home, CHECK, CheckSchema) ?? { checkedAt: null, latest: null, announced: null }
}

export function writeCheckState(home: string, s: CheckState): void {
  writeJson(home, CHECK, s)
}

/** True when a process with this pid exists. EPERM means it exists but isn't ours to signal. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** What update.lock holds: `pid` is null when it isn't a positive whole number. Null when there is no such file. */
function readLock(path: string): { pid: number | null } | null {
  let text: string
  try {
    text = readFileSync(path, 'utf8').trim()
  } catch {
    return null
  }
  const pid = /^\d+$/.test(text) ? Number(text) : 0
  return { pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null }
}

/** A temp file holding `pid` in full, to be put in place as the lock in one step. The caller removes it. */
function writeLockTemp(path: string, pid: number): string {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${pid}\n`, { mode: 0o600 })
  return tmp
}

/**
 * Creates the lock only if it doesn't exist. False when it does. The pid is written to a temp file
 * first and the file linked into place, so the lock never exists without its pid in it (a reader
 * that saw it empty would take it for stale).
 */
function createLock(path: string, pid: number): boolean {
  const tmp = writeLockTemp(path, pid)
  try {
    linkSync(tmp, path)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw e
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** A takeover takes microseconds, so a claim this old was left by a process that died in the middle of one. */
const CLAIM_STALE_MS = 30_000

/**
 * The right to replace a stale lock, held by one process at a time (create-if-missing, like the lock
 * itself). Without it, two processes that both see the same dead owner could each replace the lock and
 * both believe they hold it. Returns what gives the claim up, or null when someone else holds it.
 */
function claimTakeover(path: string): (() => void) | null {
  const claim = `${path}.claim`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(claim, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
      return () => rmSync(claim, { force: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
    try {
      if (Date.now() - statSync(claim).mtimeMs < CLAIM_STALE_MS) return null
      rmSync(claim, { force: true })
    } catch {}
  }
  return null
}

/**
 * Takes update.lock so only one update runs at a time. It holds the pid of its owner; a lock whose
 * pid isn't alive (a crashed update) is taken over. Returns a function that gives the lock up, or
 * null when another update holds it.
 */
export function acquireLock(home: string, pid = process.pid, alive: (pid: number) => boolean = pidAlive): (() => void) | null {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = join(home, LOCK)
  // Only remove the lock while it is still ours: after a takeover it may belong to someone else.
  const release = () => {
    if (readLock(path)?.pid === pid) rmSync(path, { force: true })
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (createLock(path, pid)) return release
    const held = readLock(path)
    if (held === null) continue // it was released just now: try to create it again
    if (held.pid !== null && alive(held.pid)) return null
    // Its owner is dead (or it holds no pid). Replace it under the claim, and only if it is still the lock we looked at.
    const unclaim = claimTakeover(path)
    if (!unclaim) return null
    try {
      if (readLock(path)?.pid === held.pid) {
        const tmp = writeLockTemp(path, pid)
        try {
          renameSync(tmp, path)
        } finally {
          rmSync(tmp, { force: true })
        }
        return release
      }
    } finally {
      unclaim()
    }
  }
  return null
}

/** True while an update is running: update.lock holds a pid that is alive. Takes nothing and changes nothing. */
export function lockHeld(home: string, alive: (pid: number) => boolean = pidAlive): boolean {
  const held = readLock(join(home, LOCK))
  return held !== null && held.pid !== null && alive(held.pid)
}
