import { spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { TRAY_EXE } from '../shared/release-targets'
import { selfCommand } from '../shared/runtime'
import { cleanOldBackups } from '../update/swap'
import type { UpdateChecker, UpdateView } from '../update/checker'
import { lockHeld, readProgress, type UpdateProgress } from '../update/state'

/** The menu bar or tray app as it last said who it is (the X-Tgmcp-App header). */
export interface AppSeen {
  kind: 'menubar' | 'tray'
  version: string
  seenAt: string
}

export type InstallAnswer = { ok: true } | { ok: false; status: 409 | 423; message: string; progress?: UpdateProgress | null }

export interface DaemonUpdatesOptions {
  home: string
  checker: UpdateChecker
  /** Starts `tgmcp update` for this version, detached, so it outlives this daemon. */
  spawnUpdate(version: string): void
  log(msg: string): void
}

/** `menubar/1.3.0` or `tray/1.3.0`; anything else is not an app we know. */
export function parseAppHeader(value: string | null): Omit<AppSeen, 'seenAt'> | null {
  const m = /^(menubar|tray)\/(\d{1,6}\.\d{1,6}\.\d{1,6})$/.exec(value?.trim() ?? '')
  return m ? { kind: m[1] as AppSeen['kind'], version: m[2]! } : null
}

/**
 * What the daemon does for updates: it serves the checker's view and the app's version, and starts
 * an install the app asked for. The install itself runs in a separate `tgmcp update` process, which
 * stops this daemon when it is ready (see src/update/install.ts).
 */
export class DaemonUpdates {
  #app: AppSeen | null = null

  constructor(private readonly o: DaemonUpdatesOptions) {}

  noteApp(header: string | null): void {
    const app = parseAppHeader(header)
    if (app) this.#app = { ...app, seenAt: new Date().toISOString() }
  }

  app(): AppSeen | null {
    return this.#app
  }

  view(): UpdateView {
    return this.o.checker.view()
  }

  check(): Promise<UpdateView> {
    return this.o.checker.checkNow()
  }

  /** Only the release the daemon knows to be newer, and only one update at a time. */
  install(version: unknown): InstallAnswer {
    if (lockHeld(this.o.home)) {
      return { ok: false, status: 423, message: 'An update is already running.', progress: readProgress(this.o.home) }
    }
    const latest = this.o.checker.view().latest
    if (!latest || typeof version !== 'string' || version !== latest.version) {
      return { ok: false, status: 409, message: latest ? `The latest release is tgmcp ${latest.version}.` : 'No newer release is known. Check for updates first.' }
    }
    this.o.log(`update to tgmcp ${version} asked for by the app`)
    this.o.spawnUpdate(version)
    return { ok: true }
  }

  seen(body: unknown): boolean {
    const b = (body ?? {}) as { version?: unknown; progress?: unknown }
    if (typeof b.version === 'string') {
      this.o.checker.markAnnounced(b.version)
      return true
    }
    if (b.progress === true) {
      this.o.checker.markProgressShown()
      return true
    }
    return false
  }
}

/**
 * The real spawnUpdate: `tgmcp update --yes --from-daemon --version <v>`, in its own process group
 * (so launchd stopping this daemon doesn't take it along), with its output in update.log.
 */
export function spawnUpdater(home: string, log: (msg: string) => void): (version: string) => void {
  return version => {
    const out = openSync(join(home, 'update.log'), 'a', 0o600)
    try {
      const [cmd, ...pre] = selfCommand()
      const child = spawn(cmd!, [...pre, 'update', '--yes', '--from-daemon', '--version', version], {
        detached: true,
        stdio: ['ignore', out, out],
        windowsHide: true,
      })
      child.on('error', e => log(`update to tgmcp ${version} could not start: ${e.message}`))
      child.unref()
    } finally {
      closeSync(out)
    }
  }
}

/**
 * At start, the update before this version left the old exes beside the new ones (Windows can't delete
 * a running exe). They go now, unless an update still runs: that one names them as the way back until
 * it has seen the daemon and the app come back.
 */
export function cleanBackupsAtStart(home: string, execPath: string, platform: NodeJS.Platform = process.platform): void {
  if (lockHeld(home)) return
  cleanOldBackups([execPath, join(dirname(execPath), TRAY_EXE)], platform)
}
