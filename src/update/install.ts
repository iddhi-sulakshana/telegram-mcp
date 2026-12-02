import { accessSync, constants, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getPaths, getPort } from '../shared/paths'
import { VERSION, isCompiled } from '../shared/runtime'
import { openSecretStore, readToken, readUiToken } from '../shared/secrets'
import { defaultGitHubDeps, downloadTo, fetchLatest, getAllowed, type GitHubDeps } from './github'
import { findInstalledApp, restartApp, type InstalledApp } from './platform'
import { hostTriple, isNewer, parseVersion, pickAssets, type ReleaseInfo } from './release'
import { checkStagedVersions, defaultVersionReader, stageArchive, verifyChecksum, type Staged, type VersionReader } from './stage'
import { acquireLock, readProgress, writeProgress, type UpdatePhase, type UpdateProgress } from './state'
import { backupName, swapAll, type SwapItem } from './swap'

// The one path every update takes, from the app or a terminal: take the lock, refuse what can't
// work, download and check the latest release, swap tgmcp and the app together, restart both, and
// wait until both run the new version. Everything up to the swap leaves the install as it was.
// After it nothing is undone (spec 4.8): a failure says what to start, and where the old files are.

const ARCHIVE_MAX_BYTES = 300 * 1024 * 1024
const SHA256_MAX_BYTES = 4 * 1024
const POLL_MS = 1000
const STATUS_TIMEOUT_MS = 3000
const STOP_TIMEOUT_MS = 5000
const UNCHANGED = 'Nothing was changed.'
const WORK_PREFIX = '.tgmcp-update-'
const UNREACHABLE =
  "A daemon is running, but this tgmcp can't reach it with its settings (or it didn't answer in time), so it can't restart it on the new version. " +
  'Run the update with the same TELEGRAM_MCP_HOME, TELEGRAM_MCP_PORT and TELEGRAM_MCP_SECRET_STORE as the daemon, or use Update in the menu bar or tray app. ' +
  UNCHANGED

/** What the daemon's /status says about the update: the version it runs, and the app it last heard from. */
export interface DaemonStatus {
  version: string
  app: { kind: string; version: string; seenAt: string } | null
}

/**
 * Whether a daemon runs, and whether this tgmcp can work with it:
 * - `down`: nothing answers the open `GET /health`;
 * - `unreachable`: something answers, but `/status` won't give us an answer with our `token`, or
 *   there is no `ui-token` to ask it to stop (this tgmcp runs with other settings than the daemon);
 * - `up`: both work.
 */
export type DaemonReach = 'down' | 'unreachable' | 'up'

export interface DaemonLink {
  /** Asked before the swap: whether there is a daemon to stop, and whether this tgmcp can stop it. */
  probe(): Promise<DaemonReach>
  /** `GET /status` with the bridge `token`. Null when no daemon answers, or it refuses. */
  status(): Promise<DaemonStatus | null>
  /** `POST /admin/update/stop` with the `ui-token`: the daemon exits so whatever runs it starts the new file. True when it agreed. */
  stopForUpdate(): Promise<boolean>
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function parseStatus(body: unknown): DaemonStatus {
  const update = isObject(body) && isObject(body.update) ? body.update : null
  const app = isObject(body) && isObject(body.app) ? body.app : null
  return {
    // A daemon that answers without saying its version still runs; it just isn't the new one.
    version: typeof update?.current === 'string' ? update.current : '',
    app:
      app && typeof app.kind === 'string' && typeof app.version === 'string' && typeof app.seenAt === 'string'
        ? { kind: app.kind, version: app.version, seenAt: app.seenAt }
        : null,
  }
}

/**
 * The daemon on `port`, through the two tokens. Both are read before the swap: after it the running
 * tgmcp is a renamed file, and macOS may not hand Keychain items to it.
 */
/** A fetch that gave up waiting, as opposed to one nothing answered (a refused connection). */
const timedOut = (e: unknown) => e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')

export function daemonLink(port: number, token: string | null, uiToken: string | null, timeoutMs = STATUS_TIMEOUT_MS): DaemonLink {
  const base = `http://127.0.0.1:${port}`
  const status = async (): Promise<DaemonStatus | null> => {
    if (!token) return null
    try {
      const res = await fetch(`${base}/status`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) {
        await res.body?.cancel()
        return null
      }
      return parseStatus(await res.json())
    } catch {
      return null
    }
  }
  return {
    async probe() {
      try {
        // Any answer at all means the port is taken: by a daemon this tgmcp may not be able to talk to.
        const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(timeoutMs) })
        await res.body?.cancel()
      } catch (e) {
        // A daemon too busy to answer in time is still there: only a refused connection means none.
        return timedOut(e) ? 'unreachable' : 'down'
      }
      if (!uiToken || (await status()) === null) return 'unreachable'
      // The ui-token is what the stop needs: check it now, before anything changes, not after the swap.
      try {
        const res = await fetch(`${base}/ui/update`, { headers: { authorization: `Bearer ${uiToken}` }, signal: AbortSignal.timeout(timeoutMs) })
        await res.body?.cancel()
        return res.ok ? 'up' : 'unreachable'
      } catch {
        return 'unreachable'
      }
    },
    status,
    async stopForUpdate() {
      if (!uiToken) return false
      try {
        const res = await fetch(`${base}/admin/update/stop`, {
          method: 'POST',
          headers: { authorization: `Bearer ${uiToken}` },
          signal: AbortSignal.timeout(STOP_TIMEOUT_MS),
        })
        await res.body?.cancel()
        return res.ok
      } catch {
        return false
      }
    },
  }
}

export interface InstallDeps {
  github: GitHubDeps
  /** The installed tgmcp, links resolved: the file that is replaced. */
  execPath: string
  platform: NodeJS.Platform
  /** The daemon's folder: update.json and update.lock. */
  home: string
  /** The release build this computer takes; null when there is none. */
  triple: string | null
  releaseBuild: boolean
  versions: VersionReader
  /** The menu bar or tray app updated along with tgmcp, and whether it was running. */
  app: InstalledApp | null
  daemon: DaemonLink
  /** Restarts it on its new files; a rejected promise or a throw means it couldn't be. */
  restartApp(app: InstalledApp): void | Promise<void>
  /** Whether the app runs now, asked right before the swap (it may have been opened during the download). app.running when absent. */
  appRunning?(app: InstalledApp): boolean
  writable(dir: string): boolean
  now(): number
  sleep(ms: number): Promise<void>
  /** How long the daemon and the app get to come back on the new version. */
  waitMs: number
}

/** The real thing. Reads both tokens now, before anything is swapped. */
export async function defaultInstallDeps(): Promise<InstallDeps> {
  const paths = getPaths()
  const platform = process.platform
  const execPath = realpathSync(process.execPath)
  const secrets = openSecretStore(paths)
  const token = await readToken(secrets)
  const uiToken = await readUiToken(secrets)
  return {
    github: defaultGitHubDeps(),
    execPath,
    platform,
    home: paths.home,
    triple: hostTriple(),
    releaseBuild: isCompiled(),
    versions: defaultVersionReader,
    app: findInstalledApp(execPath, platform),
    daemon: daemonLink(getPort(), token, uiToken),
    restartApp,
    appRunning: app => {
      const now = findInstalledApp(execPath, platform)
      return now?.path === app.path && now.running
    },
    writable(dir) {
      try {
        accessSync(dir, constants.W_OK)
        return true
      } catch {
        return false
      }
    },
    now: () => Date.now(),
    sleep: ms => Bun.sleep(ms),
    // On macOS the new daemon and app each wait for the person to answer a Keychain prompt.
    waitMs: platform === 'darwin' ? 120_000 : 60_000,
  }
}

export interface UpdateResult {
  ok: boolean
  message: string
}

interface RunOptions {
  /** The version the person agreed to; null to take whatever the latest release is. */
  version: string | null
  deps: InstallDeps
  out(line: string): void
  /** Write each step to update.json, for the daemon to show in the app. */
  progress?: boolean
}

const why = (e: unknown) => (e instanceof Error ? e.message : String(e))
const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`)
const appName = (app: InstalledApp) => (app.kind === 'menubar' ? 'menu bar app' : 'tray app')
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined

function alreadyRunning(p: UpdateProgress | null): string {
  if (!p || p.phase === 'done' || p.phase === 'failed') return 'An update is already running.'
  return `An update${p.to ? ` to tgmcp ${p.to}` : ''} is already running: ${p.message}`
}

/** Prints each step and, when asked, records it in update.json. */
function reporter(o: RunOptions) {
  const startedAt = new Date(o.deps.now()).toISOString()
  let to = o.version ?? ''
  const record = (phase: UpdatePhase, message: string) => {
    if (!o.progress) return
    const finished = phase === 'done' || phase === 'failed'
    try {
      writeProgress(o.deps.home, { from: VERSION, to, phase, message, startedAt, finishedAt: finished ? new Date(o.deps.now()).toISOString() : null, shown: false })
    } catch (e) {
      // Progress is only for showing: an update half done must not stop over it.
      o.out(`(Couldn't record the progress in update.json: ${why(e)})`)
    }
  }
  return {
    target(version: string) {
      to = version
    },
    step(phase: UpdatePhase, message: string) {
      record(phase, message)
      o.out(message)
    },
    end(ok: boolean, message: string): UpdateResult {
      record(ok ? 'done' : 'failed', message)
      return { ok, message }
    },
  }
}
type Reporter = ReturnType<typeof reporter>

/** Why this install can't update itself (spec 4.2), with what to do instead; null when it can. */
function preflight(deps: InstallDeps): string | null {
  if (!deps.releaseBuild) return "This tgmcp runs from a checkout, so it doesn't update itself: update it with `git pull`."
  if (!deps.triple) return "There is no release build of tgmcp for this computer, so it can't update itself."
  const bin = dirname(deps.execPath)
  if (!deps.writable(bin)) {
    return `Can't update: tgmcp is in ${bin}, which you can't write to. Update it with the installer instead, or move tgmcp to a folder you own. ${UNCHANGED}`
  }
  if (deps.app) {
    const dir = dirname(deps.app.path)
    if (!deps.writable(dir)) {
      return (
        `Can't update: the ${appName(deps.app)} is in ${dir}, which you can't write to, and tgmcp and the app are updated together. ` +
        `Move the app to a folder you own and run \`tgmcp menubar\`, or update both with the installer. ${UNCHANGED}`
      )
    }
  }
  return null
}

/** Removes download folders beside tgmcp. Only a crashed update leaves one: the lock is ours, so none is in use. */
function removeLeftovers(dir: string): void {
  try {
    for (const name of readdirSync(dir)) {
      if (name.startsWith(WORK_PREFIX)) rmSync(join(dir, name), { recursive: true, force: true })
    }
  } catch {
    // Untidy, not harmful: the update doesn't need them gone.
  }
}

/** Shared with runUpdate's cleanup and its last-resort error message. */
interface Work {
  /** The download folder beside tgmcp, removed at the end. */
  dir: string | null
  /** Set once the swap is done: from then on the new files stay. */
  installed: { version: string; backups: string[] } | null
}

/**
 * Downloads, checks and installs the latest release (it must be newer than this tgmcp, and be
 * `o.version` when that is given), then restarts the daemon and the app and waits for both. Only
 * one runs at a time: a second is refused with the first one's progress. Never throws.
 */
export async function runUpdate(o: RunOptions): Promise<UpdateResult> {
  // The lock is this process's own, never the daemon's: it outlives the daemon it stops.
  let unlock: (() => void) | null
  try {
    unlock = acquireLock(o.deps.home)
  } catch (e) {
    return { ok: false, message: `Couldn't take the update lock in ${o.deps.home}: ${sentence(why(e))}` }
  }
  // Nothing is written: update.json belongs to the update that holds the lock.
  if (!unlock) return { ok: false, message: alreadyRunning(readProgress(o.deps.home)) }

  const r = reporter(o)
  const work: Work = { dir: null, installed: null }
  try {
    return await update(o, r, work)
  } catch (e) {
    // Not expected: each step handles its own failures. This keeps the promise of never throwing.
    const done = work.installed
    return r.end(
      false,
      done
        ? `tgmcp ${done.version} is installed, but the update stopped: ${sentence(why(e))} The old version is kept as ${done.backups.join(' and ')}.`
        : `The update stopped: ${sentence(why(e))} ${UNCHANGED}`,
    )
  } finally {
    if (work.dir) {
      try {
        rmSync(work.dir, { recursive: true, force: true })
      } catch {
        // A leftover download folder is untidy, not harmful.
      }
    }
    unlock()
  }
}

async function update(o: RunOptions, r: Reporter, work: Work): Promise<UpdateResult> {
  const { deps } = o
  const refusal = preflight(deps)
  if (refusal) return r.end(false, refusal)
  const triple = deps.triple! // preflight refuses a null one
  removeLeftovers(dirname(deps.execPath))
  // Asked again just before the swap, which is what counts; this only saves a download that couldn't be used.
  if ((await deps.daemon.probe()) === 'unreachable') return r.end(false, UNREACHABLE)

  r.step('checking', 'Checking GitHub for the latest release…')
  let rel: ReleaseInfo | null
  try {
    rel = await fetchLatest(deps.github)
  } catch (e) {
    return r.end(false, `Couldn't check GitHub for the latest release: ${sentence(why(e))}`)
  }
  if (!rel) return r.end(false, 'GitHub has no release of tgmcp to install.')
  if (!isNewer(rel.version, VERSION)) return r.end(false, `tgmcp ${VERSION} is up to date: the latest release is ${rel.version}.`)
  if (o.version !== null && parseVersion(o.version)?.join('.') !== rel.version) {
    return r.end(false, `Asked to install tgmcp ${o.version}, but the latest release is ${rel.version}, and only the latest is installed. ${UNCHANGED}`)
  }
  const v = rel.version
  r.target(v)
  const assets = pickAssets(rel, triple)
  if (!assets) return r.end(false, `The tgmcp ${v} release has no download for this computer (${triple}). ${UNCHANGED}`)

  // Next to tgmcp, so the new files are on the same disk and the swap is a rename.
  r.step('downloading', `Downloading tgmcp ${v}…`)
  let archive: string
  let sha256: string
  try {
    work.dir = mkdtempSync(join(dirname(deps.execPath), WORK_PREFIX))
    archive = join(work.dir, assets.archive.name)
    sha256 = new TextDecoder().decode(await getAllowed(assets.checksum.url, deps.github, SHA256_MAX_BYTES))
    await downloadTo(assets.archive.url, archive, ARCHIVE_MAX_BYTES, deps.github)
  } catch (e) {
    return r.end(false, `Couldn't download tgmcp ${v}: ${sentence(why(e))} ${UNCHANGED}`)
  }

  r.step('verifying', 'Checking the download…')
  let staged: Staged
  try {
    verifyChecksum(archive, sha256)
    staged = stageArchive(archive, triple, dirname(archive))
    checkStagedVersions(staged, v, deps.versions)
    if (deps.app && !staged.app) throw new Error(`It has no ${appName(deps.app)} to put in place of ${deps.app.path}.`)
  } catch (e) {
    return r.end(false, `The download of tgmcp ${v} didn't pass its checks: ${sentence(why(e))} ${UNCHANGED}`)
  }

  const items: SwapItem[] = [{ current: deps.execPath, staged: staged.tgmcp, backup: backupName(deps.execPath, deps.platform) }]
  if (deps.app && staged.app) items.push({ current: deps.app.path, staged: staged.app, backup: backupName(deps.app.path, deps.platform) })

  r.step('installing', `Installing tgmcp ${v}…`)
  // Asked right before the swap, while the old daemon answers: with none running there is nothing to stop
  // or wait for. One this tgmcp can't stop would keep running the old version, so that is refused here.
  const reach = await deps.daemon.probe()
  if (reach === 'unreachable') return r.end(false, UNREACHABLE)
  const appRunning = deps.app ? (deps.appRunning?.(deps.app) ?? deps.app.running) : false
  try {
    swapAll(items)
  } catch (e) {
    // swapAll puts back what it moved before it throws. An error with a cause says something didn't go back.
    const restored = !(e instanceof Error && e.cause !== undefined)
    return r.end(false, `Couldn't put tgmcp ${v} in place: ${sentence(why(e))}${restored ? ` ${UNCHANGED}` : ''}`)
  }
  work.installed = { version: v, backups: items.map(i => i.backup).filter(exists) }

  return restartAndWait(o, r, v, reach === 'up', appRunning, work.installed.backups)
}

/**
 * Restarts the daemon (if it was running) and the app (if it was), waits for both on `v`, and says
 * how it went. The app is seen through the daemon, which keeps the version each app last reported:
 * with no daemon, or an app that couldn't be restarted, there is no app to wait for.
 */
async function restartAndWait(o: RunOptions, r: Reporter, v: string, daemonWasUp: boolean, appWasRunning: boolean, backups: string[]): Promise<UpdateResult> {
  const { deps } = o
  const app = appWasRunning ? deps.app : null
  const kept = `The old version is kept as ${backups.join(' and ')}.`
  const who = (withApp: boolean) => [daemonWasUp ? 'the daemon' : null, app && withApp ? `the ${appName(app)}` : null].filter(Boolean).join(' and ')

  if (daemonWasUp || app) r.step('restarting', `Restarting ${who(true)}…`)
  const stopped = daemonWasUp && (await deps.daemon.stopForUpdate())
  // The app restarts even when the daemon refused to stop: the message asks the person to restart the
  // daemon, and after that a new app is what works with it (an old one gets 403 from a new daemon).
  let appRestarted = false
  if (app) {
    try {
      await deps.restartApp(app)
      appRestarted = true
    } catch (e) {
      o.out(`Couldn't restart the ${appName(app)}: ${sentence(why(e))}`)
    }
  }
  const appMissing = app && `the ${appName(app)} didn't come back. Start it with \`tgmcp menubar\``

  if (daemonWasUp && !stopped) {
    const restart =
      deps.platform === 'darwin'
        ? 'Restart it with `tgmcp restart`, or if it runs in a terminal, stop it and run `tgmcp daemon` again.'
        : 'Stop it and run `tgmcp daemon` again.'
    return r.end(false, `tgmcp ${v} is installed, but the running daemon didn't stop, so it still runs the old version. ${restart} ${kept}`)
  }
  if (!daemonWasUp) {
    if (appMissing && !appRestarted) return r.end(false, `tgmcp ${v} is installed, but ${appMissing}, and the daemon with \`tgmcp daemon\`. ${kept}`)
    return r.end(true, `Updated to tgmcp ${v}. The daemon isn't running: start it with \`tgmcp daemon\`.`)
  }

  // `last` is the last answer the daemon gave, so one poll that times out doesn't undo what was seen.
  let last: DaemonStatus | null = null
  const keychain =
    deps.platform === 'darwin'
      ? ` If macOS asks whether ${appRestarted ? 'tgmcp and Telegram MCP' : 'tgmcp'} may use the "telegram-mcp" Keychain item, choose Always Allow.`
      : ''
  r.step('restarting', `Waiting for ${who(appRestarted)} to start on tgmcp ${v}…${keychain}`)
  const deadline = deps.now() + deps.waitMs
  for (;;) {
    last = (await deps.daemon.status()) ?? last
    if (last?.version === v && (!appRestarted || last.app?.version === v)) break
    const left = deadline - deps.now()
    if (left <= 0) break
    await deps.sleep(Math.min(POLL_MS, left))
  }

  if (last?.version !== v) {
    return r.end(false, `tgmcp ${v} is installed, but the daemon didn't come back. Start it again with \`tgmcp daemon\`. ${kept}`)
  }
  if (appMissing && last.app?.version !== v) return r.end(false, `tgmcp ${v} is installed and the daemon runs it, but ${appMissing}. ${kept}`)
  return r.end(true, `Updated to tgmcp ${v}.`)
}
