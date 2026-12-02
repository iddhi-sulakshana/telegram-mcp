import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TARGETS, archiveName } from '../src/shared/release-targets'
import { UpdateChecker, type UpdateCheckerOptions } from '../src/update/checker'
import type { GitHubDeps } from '../src/update/github'
import { UPDATE_REPO, hostTriple, parseRelease } from '../src/update/release'
import { acquireLock, readCheckState, readProgress, writeCheckState, writeProgress, type UpdateProgress } from '../src/update/state'

const API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`

const realSetTimeout = globalThis.setTimeout
const realRandom = Math.random

let home: string
const started: UpdateChecker[] = []
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tgmcp-update-checker-'))
  gh.reset()
})
afterEach(() => {
  for (const c of started.splice(0)) c.stop()
  globalThis.setTimeout = realSetTimeout
  Math.random = realRandom
  rmSync(home, { recursive: true, force: true })
})

/**
 * Records the delay of every timer the checker sets from now on, so a test can read the waits it chose
 * without waiting them out. The request timeout inside fetchLatest is left out: it is not the checker's.
 */
function watchTimers(): number[] {
  const delays: number[] = []
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms !== REQUEST_TIMEOUT_MS) delays.push(ms ?? 0)
    return realSetTimeout(fn, ms)
  }) as unknown as typeof setTimeout
  return delays
}
const REQUEST_TIMEOUT_MS = 60_000

/** What GitHub's `releases/latest` answers for `version`, with this machine's archive and checksum unless `assets` says otherwise. */
function releaseJson(version: string, assets: Assets = 'both') {
  const name = archiveName(TARGETS.find(t => t.triple === hostTriple())!)
  const url = (file: string) => `https://github.com/${UPDATE_REPO}/releases/download/v${version}/${file}`
  const all = [
    { name, browser_download_url: url(name), size: 1000 },
    { name: `${name}.sha256`, browser_download_url: url(`${name}.sha256`), size: 90 },
  ]
  return {
    tag_name: `v${version}`,
    html_url: `https://github.com/${UPDATE_REPO}/releases/tag/v${version}`,
    published_at: '2026-12-01T10:00:00Z',
    draft: false,
    prerelease: false,
    assets: assets === 'both' ? all : assets === 'archive-only' ? all.slice(0, 1) : [],
  }
}

type Assets = 'both' | 'archive-only' | 'none'

interface FakeGitHub {
  requests: string[]
  /** When each request came (Date.now()). */
  times: number[]
  /** What the next request is answered with. */
  answer: () => Promise<Response>
  deps: GitHubDeps
  reset(): void
  /** The latest release is `version`. */
  release(version: string, assets?: Assets): void
}

/** A stand-in for GitHub: what requests are answered with, and which came. */
const gh: FakeGitHub = {
  requests: [],
  times: [],
  answer: () => Promise.resolve(new Response('', { status: 404 })),
  deps: {
    userAgent: 'tgmcp/test',
    fetcher: async url => {
      gh.requests.push(url)
      gh.times.push(Date.now())
      return gh.answer()
    },
  },
  reset() {
    gh.requests = []
    gh.times = []
    gh.answer = () => Promise.resolve(new Response('', { status: 404 }))
  },
  release(version, assets) {
    gh.answer = () => Promise.resolve(Response.json(releaseJson(version, assets)))
  },
}

function make(over: Partial<UpdateCheckerOptions> = {}) {
  const logs: string[] = []
  const checker = new UpdateChecker({
    home,
    version: '1.3.0',
    releaseBuild: true,
    enabled: () => true,
    github: gh.deps,
    log: m => logs.push(m),
    firstDelayMs: 10,
    intervalMs: 50,
    jitterMs: 0,
    ...over,
  })
  started.push(checker)
  return { checker, logs }
}

const EARLY_MS = 5

const sleep = (ms: number) => new Promise(r => realSetTimeout(r, ms))

async function until(cond: () => boolean, what: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(5)
  }
}

describe('the background check', () => {
  // Timing checks are lower bounds only: a timer never fires early, and a busy machine only makes
  // these later. EARLY_MS covers the millisecond rounding between Date.now() and the timers.
  test('checks after the first delay and again on the interval', async () => {
    gh.release('1.4.0')
    const { checker } = make({ firstDelayMs: 40, intervalMs: 100 })
    const startedAt = Date.now()
    checker.start()
    expect(gh.requests).toEqual([])
    expect(checker.view().latest).toBeNull()

    await until(() => gh.requests.length >= 1, 'the first check')
    await until(() => checker.view().checkedAt !== null, 'the first check to be stored')
    expect(gh.requests[0]).toBe(API)
    expect(checker.view().latest?.version).toBe('1.4.0')
    expect(readCheckState(home).latest?.version).toBe('1.4.0')

    await until(() => gh.requests.length >= 3, 'two more checks')
    expect(gh.times[0]! - startedAt).toBeGreaterThanOrEqual(40 - EARLY_MS)
    expect(gh.times[1]! - gh.times[0]!).toBeGreaterThanOrEqual(100 - EARLY_MS)
    expect(gh.times[2]! - gh.times[1]!).toBeGreaterThanOrEqual(100 - EARLY_MS)
  })

  test('the first check waits for the first delay, not the interval', async () => {
    const { checker } = make({ firstDelayMs: 40, intervalMs: 60_000 })
    const startedAt = Date.now()
    checker.start()
    // An interval-long wait would not come within this.
    await until(() => gh.requests.length >= 1, 'the first check', 1500)
    expect(gh.times[0]! - startedAt).toBeGreaterThanOrEqual(40 - EARLY_MS)
  })

  test('does nothing in a source build or with updates.check false', async () => {
    make({ releaseBuild: false }).checker.start()
    make({ enabled: () => false }).checker.start()
    await sleep(200)
    expect(gh.requests).toEqual([])
  })

  test('reads updates.check each time, so switching it on needs no restart', async () => {
    let on = false
    make({ enabled: () => on }).checker.start()
    await sleep(120)
    expect(gh.requests).toEqual([])
    on = true
    await until(() => gh.requests.length >= 1, 'a check after it was switched on')
  })

  test('a failed check is quiet and keeps the last result', async () => {
    gh.release('1.4.0')
    const { checker, logs } = make()
    await checker.checkNow()
    const before = readCheckState(home)
    expect(before.latest?.version).toBe('1.4.0')

    gh.answer = () => Promise.reject(new Error('getaddrinfo ENOTFOUND api.github.com'))
    const afterOffline = await checker.checkNow()
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('update check failed')
    expect(logs[0]).toContain('ENOTFOUND')

    gh.answer = () => Promise.resolve(new Response('rate limited', { status: 403 }))
    const afterLimit = await checker.checkNow()
    expect(logs).toHaveLength(2)
    expect(logs[1]).toContain('403')

    for (const v of [afterOffline, afterLimit]) {
      expect(v.latest?.version).toBe('1.4.0')
      expect(v.checkedAt).toBe(before.checkedAt)
    }
    expect(readCheckState(home)).toEqual(before)
  })

  test('keeps trying on the interval after a failure', async () => {
    gh.answer = () => Promise.reject(new Error('offline'))
    const { checker, logs } = make()
    checker.start()
    await until(() => gh.requests.length >= 3, 'three attempts')
    expect(logs.length).toBeGreaterThanOrEqual(2)
    expect(logs.every(l => l.includes('update check failed'))).toBe(true)
    expect(checker.view().checkedAt).toBeNull()
  })
})

describe('after a restart', () => {
  const rememberCheckAt = (ms: number | string) =>
    writeCheckState(home, { checkedAt: typeof ms === 'number' ? new Date(ms).toISOString() : ms, latest: null, announced: null })

  test('waits out what is left of the interval since the last check', async () => {
    const last = Date.now() - 100
    rememberCheckAt(last)
    const { checker } = make({ firstDelayMs: 10, intervalMs: 300 })
    checker.start()
    await until(() => gh.requests.length >= 1, 'the first check')
    expect(gh.times[0]!).toBeGreaterThanOrEqual(last + 300 - EARLY_MS)
  })

  test.each([
    ['an old check', () => Date.now() - 3_600_000],
    ['a check time nobody can read', () => 'sometime last week'],
  ])('waits just the first delay after %s', async (_name, when) => {
    rememberCheckAt(when())
    const { checker } = make({ firstDelayMs: 40, intervalMs: 300 })
    const startedAt = Date.now()
    checker.start()
    await until(() => gh.requests.length >= 1, 'the first check', 1500)
    expect(gh.times[0]! - startedAt).toBeGreaterThanOrEqual(40 - EARLY_MS)
  })

  test('a check time in the future (the clock was set back) holds the next one back by an interval at most', async () => {
    rememberCheckAt(Date.now() + 3_600_000)
    const { checker } = make({ firstDelayMs: 10, intervalMs: 100 })
    checker.start()
    await until(() => gh.requests.length >= 1, 'the first check', 1500)
  })
})

describe('the wait between checks', () => {
  test.each([
    ['the interval less the jitter, at the least', 0, 40],
    ['the interval, in the middle of the jitter', 0.5, 100],
    ['the interval plus the jitter, at the most', 1, 160],
  ])('is %s', async (_name, roll, wait) => {
    Math.random = () => roll
    const delays = watchTimers()
    make({ firstDelayMs: 5, intervalMs: 100, jitterMs: 60 }).checker.start()
    await until(() => delays.length >= 3, 'two waits after the first')
    // The first wait is the first delay, with no jitter.
    expect(delays.slice(0, 3)).toEqual([5, wait, wait])
  })

  test.each([
    ['a second at the least, when the interval is longer than that', 2000, 5000, 1000],
    ['a millisecond at the least, for the short intervals only tests use', 50, 200, 1],
  ])('is %s', async (_name, intervalMs, jitterMs, least) => {
    Math.random = () => 0 // the jitter that takes the most off: the wait would be below zero
    const delays = watchTimers()
    make({ firstDelayMs: 5, intervalMs, jitterMs }).checker.start()
    await until(() => delays.length >= 2, 'a wait after the first')
    expect(delays.slice(0, 2)).toEqual([5, least])
  })
})

describe('the loop never stops on its own', () => {
  test('a throw from enabled() is logged once, and the next check still runs', async () => {
    gh.release('1.4.0')
    let asked = 0
    const { checker, logs } = make({
      enabled: () => {
        if (asked++ === 0) throw new Error('config exploded')
        return true
      },
    })
    checker.start()
    await until(() => gh.requests.length >= 1, 'a check after the throw')
    expect(asked).toBeGreaterThanOrEqual(2)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('config exploded')
  })

  test('not even when the log line for it throws', async () => {
    let asked = 0
    const { checker } = make({
      enabled: () => {
        if (asked++ === 0) throw new Error('config exploded')
        return true
      },
      log: () => {
        throw new Error('the log is closed')
      },
    })
    checker.start()
    await until(() => gh.requests.length >= 1, 'a check after the throw')
  })
})

describe('checkNow', () => {
  test('checks even with updates.check false, and says what it found', async () => {
    gh.release('1.4.0')
    const { checker } = make({ enabled: () => false })
    const v = await checker.checkNow()
    expect(gh.requests).toHaveLength(1)
    expect(v.latest?.version).toBe('1.4.0')
    expect(v.checkedAt).not.toBeNull()
    expect(v).toEqual(checker.view())
  })

  test('in a source build asks nobody and offers nothing', async () => {
    gh.release('1.4.0')
    const { checker } = make({ releaseBuild: false })
    const v = await checker.checkNow()
    expect(gh.requests).toEqual([])
    expect(v).toMatchObject({ current: '1.3.0', releaseBuild: false, latest: null, checkedAt: null, announce: false })
  })

  test('a check already running is reused, not doubled', async () => {
    let answer!: (r: Response) => void
    gh.answer = () => new Promise<Response>(r => (answer = r))
    const { checker } = make()
    const first = checker.checkNow()
    const second = checker.checkNow()
    await until(() => gh.requests.length === 1, 'the request')
    await sleep(30)
    expect(gh.requests).toHaveLength(1)
    answer(Response.json(releaseJson('1.4.0')))
    const [a, b] = await Promise.all([first, second])
    expect(a.latest?.version).toBe('1.4.0')
    expect(b).toEqual(a)
    expect(gh.requests).toHaveLength(1)

    // Once it has finished, the next one is a new request.
    gh.release('1.4.0')
    await checker.checkNow()
    expect(gh.requests).toHaveLength(2)
  })

  test('a background check that is running is reused too', async () => {
    let answer!: (r: Response) => void
    gh.answer = () => new Promise<Response>(r => (answer = r))
    const { checker } = make({ firstDelayMs: 5, intervalMs: 60_000 })
    checker.start()
    await until(() => gh.requests.length === 1, 'the background request')
    const manual = checker.checkNow()
    await sleep(30)
    expect(gh.requests).toHaveLength(1)
    answer(Response.json(releaseJson('1.4.0')))
    expect((await manual).latest?.version).toBe('1.4.0')
    expect(gh.requests).toHaveLength(1)
  })
})

describe('view', () => {
  test('offers a release that is newer and has this platform archive and checksum', async () => {
    gh.release('1.4.0')
    const { checker } = make()
    const v = await checker.checkNow()
    expect(v).toEqual({
      current: '1.3.0',
      releaseBuild: true,
      latest: {
        version: '1.4.0',
        notesUrl: `https://github.com/${UPDATE_REPO}/releases/tag/v1.4.0`,
        publishedAt: '2026-12-01T10:00:00Z',
      },
      checkedAt: v.checkedAt,
      announce: true,
      progress: null,
    })
    expect(Date.parse(v.checkedAt!)).toBeGreaterThan(0)
  })

  test.each([
    ['the same version', '1.3.0', 'both'],
    ['an older one', '1.2.0', 'both'],
    ['one with no archive for this platform yet', '1.4.0', 'none'],
    ['one with the archive but no checksum', '1.4.0', 'archive-only'],
  ] as const)('offers nothing for %s, but still records the check', async (_name, version, assets) => {
    gh.release(version, assets)
    const { checker } = make()
    const v = await checker.checkNow()
    expect(v.latest).toBeNull()
    expect(v.announce).toBe(false)
    expect(v.checkedAt).not.toBeNull()
    // The release is kept as the latest known; it just isn't offered.
    expect(readCheckState(home).latest?.version).toBe(version)
  })

  test('no release (GitHub answers 404) clears what was known, and records the check', async () => {
    gh.release('1.4.0')
    const { checker } = make()
    await checker.checkNow()
    gh.answer = () => Promise.resolve(new Response('', { status: 404 }))
    const v = await checker.checkNow()
    expect(v.latest).toBeNull()
    expect(readCheckState(home).latest).toBeNull()
  })

  test('a source build offers nothing, whatever an old state file holds', () => {
    const rel = parseRelease(releaseJson('1.4.0'))!
    writeCheckState(home, { checkedAt: '2026-12-01T10:00:00.000Z', latest: rel, announced: null })
    const v = make({ releaseBuild: false }).checker.view()
    expect(v.latest).toBeNull()
    expect(v.announce).toBe(false)
  })

  test('starts from what the last daemon found, with no request', () => {
    const rel = parseRelease(releaseJson('1.4.0'))!
    writeCheckState(home, { checkedAt: '2026-12-01T10:00:00.000Z', latest: rel, announced: null })
    const v = make().checker.view()
    expect(gh.requests).toEqual([])
    expect(v.latest?.version).toBe('1.4.0')
    expect(v.checkedAt).toBe('2026-12-01T10:00:00.000Z')
  })

  test('serves the progress the installer wrote, as it is now', () => {
    const { checker } = make()
    expect(checker.view().progress).toBeNull()
    writeProgress(home, progress())
    expect(checker.view().progress).toEqual(progress())
    writeProgress(home, progress({ phase: 'installing' }))
    expect(checker.view().progress?.phase).toBe('installing')
  })
})

describe('announce', () => {
  test('is true once per version, across a new checker on the same home', async () => {
    gh.release('1.4.0')
    const a = make().checker
    expect((await a.checkNow()).announce).toBe(true)
    a.markAnnounced('1.4.0')
    expect(a.view().announce).toBe(false)

    // The same release found again is not news.
    expect((await a.checkNow()).announce).toBe(false)

    const b = make().checker
    expect(b.view().latest?.version).toBe('1.4.0')
    expect(b.view().announce).toBe(false)

    gh.release('1.5.0')
    expect((await b.checkNow()).announce).toBe(true)
    // A third checker has not been told about 1.5.0 either.
    expect(make().checker.view().announce).toBe(true)
    b.markAnnounced('1.5.0')
    expect(make().checker.view().announce).toBe(false)
    expect(readCheckState(home).announced).toBe('1.5.0')
  })

  test('a check that finishes after markAnnounced does not undo it', async () => {
    gh.release('1.4.0')
    const { checker } = make()
    await checker.checkNow()
    let answer!: (r: Response) => void
    gh.answer = () => new Promise<Response>(r => (answer = r))
    const running = checker.checkNow()
    await until(() => gh.requests.length === 2, 'the second request')
    checker.markAnnounced('1.4.0')
    answer(Response.json(releaseJson('1.4.0')))
    expect((await running).announce).toBe(false)
    expect(readCheckState(home).announced).toBe('1.4.0')
  })
})

describe('markProgressShown', () => {
  const file = () => join(home, 'update.json')

  test.each(['done', 'failed'] as const)('marks a %s update as shown, keeping the rest', phase => {
    const p = progress({ phase, finishedAt: '2026-12-01T10:02:00.000Z', message: 'something to say' })
    writeProgress(home, p)
    const { checker } = make()
    checker.markProgressShown()
    expect(readProgress(home)).toEqual({ ...p, shown: true })
    expect(checker.view().progress?.shown).toBe(true)
  })

  test.each(['checking', 'downloading', 'verifying', 'installing', 'restarting'] as const)('leaves a %s update to the installer', phase => {
    writeProgress(home, progress({ phase }))
    const before = readFileSync(file(), 'utf8')
    make().checker.markProgressShown()
    expect(readFileSync(file(), 'utf8')).toBe(before)
  })

  test('writes nothing while an update holds the lock, even one that says done', () => {
    writeProgress(home, progress({ phase: 'done' }))
    const before = readFileSync(file(), 'utf8')
    const release = acquireLock(home)!
    try {
      make().checker.markProgressShown()
      expect(readFileSync(file(), 'utf8')).toBe(before)
    } finally {
      release()
    }
    make().checker.markProgressShown()
    expect(readProgress(home)?.shown).toBe(true)
  })

  test('a lock that belongs to no running update does not hold it back', () => {
    writeProgress(home, progress({ phase: 'failed' }))
    writeFileSync(join(home, 'update.lock'), 'garbage')
    make().checker.markProgressShown()
    expect(readProgress(home)?.shown).toBe(true)
  })

  test('does nothing when there is no progress, or it is already shown', () => {
    const { checker } = make()
    checker.markProgressShown()
    expect(readProgress(home)).toBeNull()
    const p = progress({ phase: 'done', shown: true })
    writeProgress(home, p)
    const before = readFileSync(file(), 'utf8')
    checker.markProgressShown()
    expect(readFileSync(file(), 'utf8')).toBe(before)
  })
})

describe('stop', () => {
  test('cancels the checks still to come, however often it was started', async () => {
    const { checker } = make()
    checker.start()
    checker.start()
    checker.stop()
    await sleep(120)
    expect(gh.requests).toEqual([])
  })

  test('a check running when it stops does not schedule another', async () => {
    let answer!: (r: Response) => void
    gh.answer = () => new Promise<Response>(r => (answer = r))
    const { checker } = make()
    checker.start()
    await until(() => gh.requests.length === 1, 'the first request')
    checker.stop()
    answer(Response.json(releaseJson('1.4.0')))
    await sleep(200)
    expect(gh.requests).toHaveLength(1)
  })

  test('can be started again', async () => {
    const { checker } = make()
    checker.start()
    checker.stop()
    checker.start()
    await until(() => gh.requests.length >= 1, 'a check after the restart')
  })

  test('its timers do not keep the process alive', async () => {
    const script = `
      import { UpdateChecker } from ${JSON.stringify(join(import.meta.dir, '../src/update/checker.ts'))}
      new UpdateChecker({ home: ${JSON.stringify(home)}, version: '1.3.0', releaseBuild: true, enabled: () => true, log() {}, firstDelayMs: 600000, intervalMs: 600000 }).start()
    `
    const proc = Bun.spawn([process.execPath, '-e', script], { stdout: 'ignore', stderr: 'pipe' })
    const stuck = setTimeout(() => proc.kill(), 8000)
    const code = await proc.exited
    clearTimeout(stuck)
    expect(code).toBe(0)
  }, 15_000)
})

function progress(over: Partial<UpdateProgress> = {}): UpdateProgress {
  return {
    from: '1.3.0',
    to: '1.4.0',
    phase: 'downloading',
    message: 'Downloading 1.4.0',
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: null,
    shown: false,
    ...over,
  }
}
