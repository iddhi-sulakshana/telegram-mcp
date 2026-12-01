import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MENUBAR_LABEL, menubarPlistPath } from '../launchd'
import { TRAY_EXE } from '../shared/release-targets'
import { getPaths } from '../shared/paths'
import { installTray } from '../tray'

// Where the menu bar or tray app is installed, whether it runs, and how to restart it. Kept apart
// from install.ts, which takes these as plain values and functions so it can be tested anywhere.

export interface InstalledApp {
  kind: 'menubar' | 'tray'
  /** The `.app` bundle (macOS) or `TelegramMCPTray.exe` (Windows). */
  path: string
  running: boolean
}

// The system's own tools, not whatever comes first on the PATH (as in stage.ts).
const LAUNCHCTL = '/bin/launchctl'
const PLUTIL = '/usr/bin/plutil'
const MENUBAR_EXE = join('Contents', 'MacOS', 'TelegramMCPBar')
const menubarJob = () => `gui/${process.getuid?.() ?? 0}/${MENUBAR_LABEL}`

function launchctl(...args: string[]): { ok: boolean; out: string } {
  const r = spawnSync(LAUNCHCTL, args, { encoding: 'utf8', timeout: 20_000 })
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() || (r.error?.message ?? '') }
}

/** The program the menu bar's launchd plist runs, or null when there is no plist or it can't be read. */
function plistProgram(plist: string): string | null {
  if (!existsSync(plist)) return null
  const r = spawnSync(PLUTIL, ['-extract', 'ProgramArguments.0', 'raw', '-o', '-', plist], { encoding: 'utf8', timeout: 20_000 })
  return r.status === 0 ? r.stdout.trim() : null
}

/**
 * The app this install updates along with tgmcp, or null when there is none.
 * - macOS: the bundle whose `Contents/MacOS/TelegramMCPBar` the menu bar's launchd plist runs (what
 *   `tgmcp menubar` set up). It runs when launchd has the job loaded: that is what `kickstart -k` restarts.
 * - Windows: `TelegramMCPTray.exe` beside tgmcp.exe. It runs when it says so (`--is-running`, which
 *   checks its single-instance mutex).
 * - Linux: none.
 * `plist` is a parameter for tests.
 */
export function findInstalledApp(execPath: string, platform: NodeJS.Platform = process.platform, plist = menubarPlistPath): InstalledApp | null {
  if (platform === 'darwin') {
    const program = plistProgram(plist)
    const suffix = `/${MENUBAR_EXE}`
    if (!program?.endsWith(suffix)) return null
    const bundle = program.slice(0, -suffix.length)
    // A plist left behind by an app that is gone: nothing to update (`tgmcp menubar` sets it up again).
    if (!bundle || !existsSync(program)) return null
    return { kind: 'menubar', path: bundle, running: launchctl('print', menubarJob()).ok }
  }
  if (platform === 'win32') {
    const tray = join(dirname(execPath), TRAY_EXE)
    if (!existsSync(tray)) return null
    const r = spawnSync(tray, ['--is-running'], { stdio: 'ignore', timeout: 10_000, windowsHide: true })
    return { kind: 'tray', path: tray, running: r.status === 0 }
  }
  return null
}

/**
 * Restarts the app on its new files. macOS: launchd kills the running app and starts the bundle its
 * plist names. Windows: the running tray is asked to quit, then the new one is set to start at login
 * and started, as `tgmcp menubar` does. Throws when that can't be done.
 */
export function restartApp(app: InstalledApp): void {
  if (app.kind === 'menubar') {
    const r = launchctl('kickstart', '-k', menubarJob())
    if (!r.ok) throw new Error(`launchctl kickstart failed${r.out ? `: ${r.out}` : ''}`)
    return
  }
  // Any copy of the tray can ask the running one to quit; it waits up to 5 s for it to go.
  spawnSync(app.path, ['--quit'], { stdio: 'ignore', timeout: 15_000, windowsHide: true })
  installTray(getPaths())
}
