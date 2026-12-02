import { getPaths } from '../shared/paths'
import { isCompiled, VERSION } from '../shared/runtime'
import { fetchLatest } from './github'
import { defaultInstallDeps, runUpdate, type InstallDeps } from './install'
import { isNewer, parseVersion, pickAssets, type ReleaseInfo } from './release'
import { lockHeld, writeProgress } from './state'

export interface UpdateIO {
  /** Whether there is a person at a terminal to ask. */
  isTTY: boolean
  ask(question: string): Promise<string>
  out(line: string): void
  /** Drafts waiting for approval now (they are dropped when the daemon restarts); null when no daemon answers. */
  pendingDrafts(): Promise<number | null>
  /** Tests; the real install by default. */
  deps?: InstallDeps
  /** Tests: how the install is set up (it reads the keystore); defaultInstallDeps by default. */
  makeDeps?: () => Promise<InstallDeps>
  /** Tests: whether this is a release build; isCompiled() by default. */
  releaseBuild?: boolean
  /** Tests: the daemon's folder, for update.json when the install can't even be set up; getPaths() by default. */
  home?: string
}

const CHECKOUT = 'This tgmcp runs from a checkout: update it with `git pull` (and `bun install`), not `tgmcp update`.'

/** What updating costs right now, as the app's confirmation says it too (spec section 3). */
export function updateWarnings(pending: number | null, platform: NodeJS.Platform): string[] {
  const drafts = pending === null ? '' : ` (${pending} waiting now)`
  const lines = [
    `Updating restarts the daemon: drafts waiting for approval are dropped${drafts}, and open Claude sessions reconnect by themselves but keep their old tgmcp until they restart.`,
  ]
  if (platform === 'darwin') {
    lines.push('macOS will ask once whether tgmcp and Telegram MCP may use the "telegram-mcp" Keychain item: choose Always Allow.')
  }
  return lines
}

/**
 * `tgmcp update [--check] [--yes] [--version x.y.z]`, and `--from-daemon` when the app asked for it
 * (the daemon starts this, with --yes, and the progress goes to update.json for the app).
 * Returns the exit code.
 */
export async function updateCommand(args: string[], io: UpdateIO): Promise<number> {
  const check = args.includes('--check')
  const fromDaemon = args.includes('--from-daemon')
  const yes = args.includes('--yes') || fromDaemon
  const at = args.indexOf('--version')
  const wanted = at >= 0 ? (args[at + 1] ?? '') : null
  if (wanted !== null && !parseVersion(wanted)) {
    io.out(`--version takes a version like 1.4.0, not "${wanted}".`)
    return 1
  }

  // Before anything else, and without touching the keystore: a checkout is updated with git.
  if (!(io.deps?.releaseBuild ?? io.releaseBuild ?? isCompiled())) {
    io.out(CHECKOUT)
    return 1
  }
  // A script or an agent must not update by accident: without a person to ask, it takes --yes.
  if (!check && !yes && !io.isTTY) {
    io.out('There is no terminal to ask on. Run `tgmcp update --yes` to update without being asked, or `tgmcp update --check` to only look.')
    return 1
  }
  // Started by the daemon for the app, a failure before the install takes over goes to update.json
  // too: otherwise the app said "Updating…" and nothing more ever happens.
  const fail = (message: string, home: string): number => {
    io.out(message)
    // While another update holds the lock, update.json is that update's: a second click must not overwrite it.
    if (fromDaemon && !lockHeld(home)) {
      const now = new Date().toISOString()
      try {
        writeProgress(home, { from: VERSION, to: wanted ?? '', phase: 'failed', message, startedAt: now, finishedAt: now, shown: false })
      } catch {
        // Only for showing; the message is in update.log either way.
      }
    }
    return 1
  }
  let deps: InstallDeps
  try {
    deps = io.deps ?? (await (io.makeDeps ?? defaultInstallDeps)())
  } catch (e) {
    return fail(`Couldn't get ready to update: ${e instanceof Error ? e.message : String(e)}`, io.home ?? getPaths().home)
  }

  let latest: ReleaseInfo | null
  try {
    latest = await fetchLatest(deps.github)
  } catch (e) {
    return fail(`Couldn't ask GitHub for the latest release: ${e instanceof Error ? e.message : String(e)}`, deps.home)
  }
  const offered = latest && isNewer(latest.version, VERSION) && deps.triple && pickAssets(latest, deps.triple) ? latest : null
  if (!offered) {
    io.out(`tgmcp ${VERSION} is the latest.`)
    return 0
  }

  io.out(`tgmcp ${offered.version} is out (you have ${VERSION}).`)
  io.out(`Release notes: ${offered.notesUrl}`)
  if (check) {
    io.out('Run `tgmcp update` to install it.')
    return 0
  }

  if (!fromDaemon) {
    for (const line of updateWarnings(await io.pendingDrafts(), deps.platform)) io.out(line)
  }
  if (!yes) {
    const answer = (await io.ask(`Update to tgmcp ${offered.version}? [y/N] `)).trim()
    if (!/^y(es)?$/i.test(answer)) {
      io.out('Nothing was changed.')
      return 0
    }
  }

  const result = await runUpdate({ version: wanted ?? offered.version, deps, out: io.out, progress: fromDaemon })
  io.out(result.message)
  return result.ok ? 0 : 1
}

const APP_NAME: Record<string, string> = { menubar: 'menu bar app', tray: 'tray app' }

/**
 * The lines `tgmcp status` adds: a newer release, the version the app last reported, and a warning
 * when the app and the daemon differ. Nothing for a daemon from before the updater.
 */
export function updateStatusLines(
  update: { current: string; latest: { version: string } | null } | undefined,
  app: { kind: string; version: string } | null,
  platform: NodeJS.Platform,
): string[] {
  if (!update) return []
  const lines: string[] = []
  if (update.latest) {
    const where = platform === 'darwin' ? 'use Update in the menu bar app, or ' : platform === 'win32' ? 'use Update in the tray app, or ' : ''
    lines.push(`update: tgmcp ${update.latest.version} is out: ${where}run \`tgmcp update\`.`)
  }
  if (app) {
    lines.push(`app: ${app.kind} ${app.version}`)
    if (app.version !== update.current) {
      lines.push(`warning: the ${APP_NAME[app.kind] ?? app.kind} is ${app.version}, the daemon is ${update.current}: update them together.`)
    }
  }
  return lines
}
