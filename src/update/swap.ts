import { lstatSync, renameSync, rmSync } from 'node:fs'

// Puts the staged tgmcp and app in place of the installed ones: both, or neither.
// Everything here is a rename within one folder. Nothing is copied into or written over an existing
// file: on macOS a running process keeps the old file by inode, and on Windows a running exe can be
// renamed but not overwritten.

/** One thing to replace: the installed `current`, the new `staged` file or folder, and where the old one goes. */
export interface SwapItem {
  current: string
  staged: string
  backup: string
}

/** The file system calls the swap makes. Injected in tests to make one of them fail. */
export interface SwapFs {
  rename(from: string, to: string): void
  /** Removes a file or a whole folder. */
  rm(path: string): void
  /** Whether anything is at the path, a link that leads nowhere included. */
  exists(path: string): boolean
}

const nodeFs: SwapFs = {
  rename: renameSync,
  rm: path => rmSync(path, { recursive: true, force: true }),
  exists: path => lstatSync(path, { throwIfNoEntry: false }) !== undefined,
}

/** What happened to one item so far, which is what undoing it has to reverse. */
interface Progress {
  item: SwapItem
  /** `current` was renamed to `backup`. */
  backedUp: boolean
  /** `staged` was renamed to `current`. */
  installed: boolean
}

const why = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * Puts every item back as it was: the new one returns to `staged`, the old one to `current`. Goes
 * through all of them even when a step fails, and returns what it could not put back.
 */
function restore(done: Progress[], fs: SwapFs): string[] {
  const left: string[] = []
  for (const { item, backedUp, installed } of [...done].reverse()) {
    const original = backedUp ? `the original is at ${item.backup}` : 'there was no original'
    if (installed) {
      try {
        fs.rename(item.current, item.staged)
      } catch (e) {
        // The new one is still in the way, so the original stays in its backup.
        left.push(`${item.current} (${why(e)}; it still holds the new one, ${original})`)
        continue
      }
    }
    if (backedUp) {
      try {
        fs.rename(item.backup, item.current)
      } catch (e) {
        left.push(`${item.current} (${why(e)}; it is missing, ${original})`)
      }
    }
  }
  return left
}

/**
 * Replaces each `current` with its `staged`, keeping the old one as `backup`. Either all items are
 * replaced or none: when a step fails, the items done so far go back and the error is thrown. If
 * putting them back fails too, the error also says what is not back and carries the first failure
 * as its `cause`. A `current` that does not exist is just filled in.
 *
 * The returned `undo` reverses a finished swap the same way, for when the new version doesn't come up.
 */
export function swapAll(items: SwapItem[], fs: SwapFs = nodeFs): { undo(): void } {
  // Old backups go first, before anything moves. On Windows one can still be locked by the old
  // process that is still running; failing here leaves everything as it was.
  for (const { backup } of items) if (fs.exists(backup)) fs.rm(backup)

  const done: Progress[] = []
  try {
    for (const item of items) {
      const step: Progress = { item, backedUp: false, installed: false }
      done.push(step)
      if (fs.exists(item.current)) {
        fs.rename(item.current, item.backup)
        step.backedUp = true
      }
      fs.rename(item.staged, item.current)
      step.installed = true
    }
  } catch (e) {
    const left = restore(done, fs)
    if (left.length === 0) throw e
    throw new Error(`${why(e)}. Not put back: ${left.join('; ')}`, { cause: e })
  }

  let undone = false
  return {
    undo() {
      if (undone) return
      undone = true
      const left = restore(done, fs)
      if (left.length > 0) throw new Error(`Not put back: ${left.join('; ')}`)
    },
  }
}

/** Where the old version of `path` is kept while the new one is tried. */
export function backupName(path: string, platform: NodeJS.Platform = process.platform): string {
  return `${path}${platform === 'win32' ? '.old' : '.previous'}`
}

/**
 * Windows only: deletes the `.old` left beside each path by the last update, now that the new
 * version runs and the old process is gone. A file that is still locked is left for the next start.
 */
export function cleanOldBackups(paths: string[], platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'win32') return
  for (const path of paths) {
    try {
      rmSync(backupName(path, platform), { recursive: true, force: true })
    } catch {
      // Still in use, or already gone. Not worth failing a start over.
    }
  }
}
