import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MENUBAR_LABEL, menubarPlistPath } from '../launchd'
import { TRAY_EXE } from '../shared/release-targets'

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
const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const MENUBAR_EXE = join('Contents', 'MacOS', 'TelegramMCPBar')
/** The tray's start-at-login value. Also in tray/App/Instance.cs and src/tray.ts. */
const RUN_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const RUN_VALUE = 'TelegramMCPTray'
const menubarJob = () => `gui/${process.getuid?.() ?? 0}/${MENUBAR_LABEL}`

function launchctl(...args: string[]): { ok: boolean; out: string } {
  const r = spawnSync(LAUNCHCTL, args, { encoding: 'utf8', timeout: 20_000 })
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() || (r.error?.message ?? '') }
}

/**
 * The program the menu bar's launchd plist runs, or null when there is no plist. A plist that is
 * there but can't be read is an error: taking it for "no app" would update tgmcp without the app.
 */
function plistProgram(plist: string): string | null {
  if (!existsSync(plist)) return null
  const r = spawnSync(PLUTIL, ['-extract', 'ProgramArguments.0', 'raw', '-o', '-', plist], { encoding: 'utf8', timeout: 20_000 })
  if (r.status === 0) return r.stdout.trim()
  const why = r.error?.message ?? (r.stderr || r.stdout || '').trim().split('\n')[0]
  throw new Error(`Couldn't read where the menu bar app is (${plist})${why ? `: ${why}` : ''}. Run \`tgmcp menubar\` to set it up again.`)
}

/** Whether `launchctl print` shows the job with a live process, not just loaded (an app quit by hand stays loaded). */
export function jobRunning(printed: string): boolean {
  return /^\s*state = running\s*$/m.test(printed) || /^\s*pid = \d+\s*$/m.test(printed)
}

/**
 * A Windows command line split into arguments, by the rules the tray's own quoting follows
 * (tray/Core/CommandLine.cs, the C runtime's): spaces split outside quotes, and backslashes only
 * escape when a quote follows them.
 */
export function splitCommandLine(line: string): string[] {
  const args: string[] = []
  let arg = ''
  let started = false
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === '\\') {
      let n = 0
      while (line[i] === '\\') {
        n++
        i++
      }
      if (line[i] === '"') {
        // 2n backslashes and a quote: n backslashes, and the quote opens or closes. 2n+1: n and a literal quote.
        arg += '\\'.repeat(n >> 1)
        if (n % 2 === 1) arg += '"'
        else quoted = !quoted
      } else {
        arg += '\\'.repeat(n)
        i-- // whatever followed the backslashes is read on the next turn
      }
      started = true
    } else if (ch === '"') {
      // Inside quotes, "" is a literal quote.
      if (quoted && line[i + 1] === '"') {
        arg += '"'
        i++
      } else {
        quoted = !quoted
      }
      started = true
    } else if ((ch === ' ' || ch === '\t') && !quoted) {
      if (started) args.push(arg)
      arg = ''
      started = false
    } else {
      arg += ch
      started = true
    }
  }
  if (started) args.push(arg)
  return args
}

/**
 * The arguments the tray starts with at login: its Run value without the program. None when there is
 * no Run value. PowerShell hands the value over as base64, so no console code page can garble a path.
 */
function trayRunArgs(): string[] {
  const script =
    `$v = (Get-ItemProperty -LiteralPath '${RUN_KEY}' -ErrorAction SilentlyContinue).'${RUN_VALUE}'; ` +
    'if ($v) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$v)) }'
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 20_000, windowsHide: true })
  if (r.error || r.status !== 0) {
    const why = r.error?.message ?? r.stderr.trim().split('\n')[0]
    throw new Error(`Couldn't read the tray app's start-at-login settings${why ? `: ${why}` : '.'}`)
  }
  const value = Buffer.from(r.stdout.trim(), 'base64').toString('utf8')
  return splitCommandLine(value).slice(1)
}

/**
 * The app this install updates along with tgmcp, or null when there is none.
 * - macOS: the bundle whose `Contents/MacOS/TelegramMCPBar` the menu bar's launchd plist runs (what
 *   `tgmcp menubar` set up). It runs when launchd shows a live process for the job.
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
    const printed = launchctl('print', menubarJob())
    return { kind: 'menubar', path: bundle, running: printed.ok && jobRunning(printed.out) }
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
 * Restarts the app on its new files. Throws when that can't be done.
 * - macOS: launchd kills the running app and starts the bundle its plist names.
 * - Windows: the running tray is asked to quit, then the tray at `app.path` (the one just put in
 *   place) is started with the arguments its Run value holds. The Run value itself is left alone:
 *   the tray wrote it, from the settings it was started with.
 */
export async function restartApp(app: InstalledApp): Promise<void> {
  if (app.kind === 'menubar') {
    const r = launchctl('kickstart', '-k', menubarJob())
    if (!r.ok) throw new Error(`launchctl kickstart failed${r.out ? `: ${r.out}` : ''}`)
    return
  }
  // Read before anything quits, so a failure leaves the running tray as it is.
  const args = trayRunArgs()
  // Any copy of the tray can ask the running one to quit; it waits up to 5 s for it to go.
  spawnSync(app.path, ['--quit'], { stdio: 'ignore', timeout: 15_000, windowsHide: true })
  const child = spawn(app.path, args, { detached: true, stdio: 'ignore' })
  // Started, or not: a launch error is reported now, not taken for a restart that worked.
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  child.unref()
}
