import { defaultGitHubDeps, fetchLatest, type GitHubDeps } from './github'
import { hostTriple, isNewer, pickAssets, type ReleaseInfo } from './release'
import { lockHeld, readCheckState, readProgress, writeCheckState, writeProgress, type CheckState, type UpdateProgress } from './state'

/** What the daemon serves about updates: for /ui/state (the apps) and /status (`tgmcp status`). */
export interface UpdateView {
  /** The running version. */
  current: string
  releaseBuild: boolean
  /** The newest release this machine could install: strictly newer than `current`, with this platform's archive and checksum. */
  latest: { version: string; notesUrl: string; publishedAt: string } | null
  checkedAt: string | null
  /** True while `latest` exists and hasn't been announced yet: the app notifies once and calls markAnnounced. */
  announce: boolean
  /** How the update the installer is running (or last ran) is going. */
  progress: UpdateProgress | null
}

export interface UpdateCheckerOptions {
  home: string
  /** The running version. */
  version: string
  releaseBuild: boolean
  /** `updates.check`, read at each background check so editing config.json takes effect without a restart. */
  enabled(): boolean
  /** Where to ask. Tests pass a fake; the daemon uses the default. */
  github?: GitHubDeps
  log(msg: string): void
  /** Default 3 minutes. */
  firstDelayMs?: number
  /** Default 12 hours. */
  intervalMs?: number
  /** Each wait after the first is the interval plus or minus up to this much. Default 30 minutes. */
  jitterMs?: number
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * The daemon's look for a newer release: once a few minutes after it starts, then every twelve hours
 * or so, in a release build with `updates.check` on. It keeps what it found (and which version it
 * already announced) in update-check.json, so a restart announces nothing twice. A failed check says
 * one line in daemon.log and changes nothing.
 */
export class UpdateChecker {
  readonly #o: UpdateCheckerOptions
  readonly #github: GitHubDeps
  readonly #triple: string | null
  #state: CheckState
  #timer: ReturnType<typeof setTimeout> | null = null
  #running = false
  #checking: Promise<void> | null = null

  constructor(o: UpdateCheckerOptions) {
    this.#o = o
    this.#github = o.github ?? defaultGitHubDeps()
    this.#triple = hostTriple()
    this.#state = readCheckState(o.home)
  }

  /** Starts the background checks. A no-op in a source build, which has nothing to update. */
  start(): void {
    if (this.#running || !this.#o.releaseBuild) return
    this.#running = true
    this.#schedule(this.#o.firstDelayMs ?? 3 * MINUTE_MS)
  }

  /** Cancels the checks still to come. One already running finishes, and schedules nothing more. */
  stop(): void {
    this.#running = false
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = null
  }

  /** Looks now, whatever `updates.check` says, and returns what is known. A source build doesn't look: it is updated with git. */
  async checkNow(): Promise<UpdateView> {
    if (this.#o.releaseBuild) await this.#check()
    return this.view()
  }

  view(): UpdateView {
    const rel = this.#o.releaseBuild ? this.#state.latest : null
    const latest = rel && this.#installable(rel) ? { version: rel.version, notesUrl: rel.notesUrl, publishedAt: rel.publishedAt } : null
    return {
      current: this.#o.version,
      releaseBuild: this.#o.releaseBuild,
      latest,
      checkedAt: this.#state.checkedAt,
      announce: latest !== null && this.#state.announced !== latest.version,
      // The installer is another process and writes this as it goes, so it is read fresh each time.
      progress: readProgress(this.#o.home),
    }
  }

  /** Records that the person was told about `version`, so no later look (or restart) tells them again. */
  markAnnounced(version: string): void {
    if (this.#state.announced === version) return
    this.#state = { ...this.#state, announced: version }
    this.#save()
  }

  /**
   * Records that the person has seen how the last update ended, so a restarted app doesn't say it
   * twice. While an update runs only the installer writes update.json, so this leaves a running
   * update's file (and one whose lock is still held) alone.
   */
  markProgressShown(): void {
    const p = readProgress(this.#o.home)
    if (!p || p.shown || (p.phase !== 'done' && p.phase !== 'failed') || lockHeld(this.#o.home)) return
    try {
      writeProgress(this.#o.home, { ...p, shown: true })
    } catch (e) {
      this.#o.log(`update.json could not be saved: ${message(e)}`)
    }
  }

  /** Newer than what runs here, and with the files this platform would install: otherwise there is "no update yet". */
  #installable(rel: ReleaseInfo): boolean {
    return isNewer(rel.version, this.#o.version) && this.#triple !== null && pickAssets(rel, this.#triple) !== null
  }

  #schedule(ms: number): void {
    // A timer already waiting means stop() and start() ran while a check was out: that loop carries on.
    if (!this.#running || this.#timer) return
    this.#timer = setTimeout(() => void this.#tick(), ms)
    // The checks must never be the reason the daemon stays up.
    this.#timer.unref()
  }

  async #tick(): Promise<void> {
    this.#timer = null
    if (this.#o.enabled()) await this.#check()
    const jitter = this.#o.jitterMs ?? 30 * MINUTE_MS
    this.#schedule((this.#o.intervalMs ?? 12 * HOUR_MS) + Math.round((Math.random() * 2 - 1) * jitter))
  }

  /** One look at GitHub; a check already running is the same one. Never throws. */
  #check(): Promise<void> {
    this.#checking ??= this.#look().finally(() => {
      this.#checking = null
    })
    return this.#checking
  }

  async #look(): Promise<void> {
    let latest: ReleaseInfo | null
    try {
      latest = await fetchLatest(this.#github)
    } catch (e) {
      this.#o.log(`update check failed: ${message(e)}`)
      return
    }
    // `this.#state` is read only now: markAnnounced may have run while the request was out.
    this.#state = { ...this.#state, checkedAt: new Date().toISOString(), latest }
    this.#save()
  }

  /** Writes update-check.json. A disk that won't take it costs a repeat announcement after a restart, not the daemon. */
  #save(): void {
    try {
      writeCheckState(this.#o.home, this.#state)
    } catch (e) {
      this.#o.log(`update-check.json could not be saved: ${message(e)}`)
    }
  }
}
