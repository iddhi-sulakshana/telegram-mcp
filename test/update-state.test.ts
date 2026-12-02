import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { ReleaseInfo } from '../src/update/release'
import { acquireLock, lockHeld, readCheckState, readProgress, writeCheckState, writeProgress, type CheckState, type UpdateProgress } from '../src/update/state'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tgmcp-update-state-'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const progress = (over: Partial<UpdateProgress> = {}): UpdateProgress => ({
  from: '1.3.0',
  to: '1.4.0',
  phase: 'downloading',
  message: 'Downloading 1.4.0',
  startedAt: '2026-12-01T10:00:00.000Z',
  finishedAt: null,
  shown: false,
  ...over,
})

const release: ReleaseInfo = {
  version: '1.4.0',
  tag: 'v1.4.0',
  notesUrl: 'https://github.com/iddhi-sulakshana/telegram-mcp/releases/tag/v1.4.0',
  publishedAt: '2026-12-01T10:00:00Z',
  assets: [{ name: 'tgmcp-aarch64-apple-darwin.tar.xz', url: 'https://github.com/x/y/releases/download/v1.4.0/a.tar.xz', size: 1234 }],
}

const mode = (path: string) => statSync(path).mode & 0o777

describe('update.json', () => {
  test('progress round-trips', () => {
    expect(readProgress(home)).toBeNull()
    const p = progress({ phase: 'done', finishedAt: '2026-12-01T10:01:00.000Z', shown: true })
    writeProgress(home, p)
    expect(readProgress(home)).toEqual(p)
    writeProgress(home, progress({ phase: 'failed', message: 'checksum mismatch' }))
    expect(readProgress(home)?.phase).toBe('failed')
  })

  test('is written privately, with no temp file left behind', () => {
    writeProgress(home, progress())
    if (process.platform !== 'win32') expect(mode(join(home, 'update.json'))).toBe(0o600)
    expect(readdirSync(home)).toEqual(['update.json'])
  })

  test('creates the home folder when it is missing', () => {
    const nested = join(home, 'not', 'yet')
    writeProgress(nested, progress())
    expect(readProgress(nested)).toEqual(progress())
  })

  test.each([
    ['not json', '{nope'],
    ['an empty file', ''],
    ['json that is not an object', '[1,2]'],
    ['null', 'null'],
    ['a phase we do not know', JSON.stringify(progress({ phase: 'exploding' as never }))],
    ['a missing field', JSON.stringify({ ...progress(), from: undefined })],
    ['a field of the wrong type', JSON.stringify({ ...progress(), shown: 'yes' })],
  ])('%s reads as absent', (_name, content) => {
    writeFileSync(join(home, 'update.json'), content)
    expect(readProgress(home)).toBeNull()
  })
})

describe('update-check.json', () => {
  test('check state round-trips', () => {
    const s: CheckState = { checkedAt: '2026-12-01T10:00:00.000Z', latest: release, announced: '1.4.0' }
    writeCheckState(home, s)
    expect(readCheckState(home)).toEqual(s)
    if (process.platform !== 'win32') expect(mode(join(home, 'update-check.json'))).toBe(0o600)
  })

  test('a state with nothing found yet round-trips', () => {
    const s: CheckState = { checkedAt: '2026-12-01T10:00:00.000Z', latest: null, announced: null }
    writeCheckState(home, s)
    expect(readCheckState(home)).toEqual(s)
  })

  test('a missing update-check.json reads as empty', () => {
    expect(readCheckState(home)).toEqual({ checkedAt: null, latest: null, announced: null })
  })

  test('a corrupt update-check.json reads as empty', () => {
    writeFileSync(join(home, 'update-check.json'), '{"checkedAt": ')
    expect(readCheckState(home)).toEqual({ checkedAt: null, latest: null, announced: null })
  })

  test.each([
    ['a release without assets', JSON.stringify({ checkedAt: null, latest: { ...release, assets: undefined }, announced: null })],
    ['an asset of the wrong shape', JSON.stringify({ checkedAt: null, latest: { ...release, assets: [{ name: 1 }] }, announced: null })],
    ['a date that is not a string', JSON.stringify({ checkedAt: 5, latest: null, announced: null })],
    ['json that is not an object', '"hello"'],
  ])('%s reads as empty', (_name, content) => {
    writeFileSync(join(home, 'update-check.json'), content)
    expect(readCheckState(home)).toEqual({ checkedAt: null, latest: null, announced: null })
  })

  test('fields an older file lacks read as null', () => {
    writeFileSync(join(home, 'update-check.json'), JSON.stringify({ checkedAt: '2026-12-01T10:00:00.000Z' }))
    expect(readCheckState(home)).toEqual({ checkedAt: '2026-12-01T10:00:00.000Z', latest: null, announced: null })
  })
})

describe('update.lock', () => {
  const lockPath = () => join(home, 'update.lock')

  test('a free lock is taken and holds our pid', () => {
    const release = acquireLock(home, 4242, () => false)
    expect(release).toBeFunction()
    expect(readFileSync(lockPath(), 'utf8').trim()).toBe('4242')
    if (process.platform !== 'win32') expect(mode(lockPath())).toBe(0o600)
    // No temp file is left behind.
    expect(readdirSync(home)).toEqual(['update.lock'])
  })

  test('uses this process and a real liveness check by default', () => {
    const first = acquireLock(home)
    expect(first).toBeFunction()
    expect(readFileSync(lockPath(), 'utf8').trim()).toBe(String(process.pid))
    // We are alive, so a second try is refused.
    expect(acquireLock(home)).toBeNull()
    first!()
  })

  test('a lock held by a live pid refuses', () => {
    writeFileSync(lockPath(), '999999\n')
    expect(acquireLock(home, 1, () => true)).toBeNull()
    expect(readFileSync(lockPath(), 'utf8').trim()).toBe('999999')
    expect(readdirSync(home)).toEqual(['update.lock'])
  })

  test('a lock held by a dead pid is taken over', () => {
    writeFileSync(lockPath(), '999999\n')
    const release = acquireLock(home, 4242, () => false)
    expect(release).toBeFunction()
    expect(readFileSync(lockPath(), 'utf8').trim()).toBe('4242')
    expect(readdirSync(home)).toEqual(['update.lock'])
  })

  test('a lock file with no pid in it counts as stale', () => {
    writeFileSync(lockPath(), 'garbage')
    // The liveness check must not even be asked about something that is not a pid.
    const release = acquireLock(home, 4242, () => true)
    expect(release).toBeFunction()
    expect(readFileSync(lockPath(), 'utf8').trim()).toBe('4242')
  })

  test('release removes update.lock', () => {
    const release = acquireLock(home, 4242, () => false)!
    release()
    expect(existsSync(lockPath())).toBe(false)
    // It can be taken again.
    expect(acquireLock(home, 4243, () => false)).toBeFunction()
  })

  test('release leaves a lock that now belongs to someone else', () => {
    const release = acquireLock(home, 4242, () => false)!
    writeFileSync(lockPath(), '5555\n')
    release()
    expect(readFileSync(lockPath(), 'utf8').trim()).toBe('5555')
  })

  test('release can be called twice', () => {
    const release = acquireLock(home, 4242, () => false)!
    release()
    expect(() => release()).not.toThrow()
  })

  test('creates the home folder when it is missing', () => {
    const nested = join(home, 'not', 'yet')
    expect(acquireLock(nested, 4242, () => false)).toBeFunction()
  })

  test('two takers of one stale lock never both win', () => {
    writeFileSync(lockPath(), '999999\n')
    const asked: number[] = []
    // While we decide the lock is stale, another process gets there first and takes it over.
    const release = acquireLock(home, 4242, pid => {
      asked.push(pid)
      if (pid === 999999) writeFileSync(lockPath(), '5555\n')
      return pid !== 999999
    })
    expect(release).toBeNull()
    expect(asked).toEqual([999999, 5555])
    // The other process's lock is still in place, and nothing was left lying around.
    expect(readFileSync(lockPath(), 'utf8').trim()).toBe('5555')
    expect(readdirSync(home)).toEqual(['update.lock'])
  })

  test('a lock is never seen without its pid, even by a process reading while it is taken', async () => {
    // A reader on its own thread polls the lock while we take and give it up over and over. It must
    // never find the file empty: a half-written lock would look stale and be taken from under us.
    const readerDir = mkdtempSync(join(tmpdir(), 'tgmcp-update-reader-'))
    try {
      const script = join(readerDir, 'reader.mjs')
      // shared[0] asks the reader to stop; the reader adds every good read to shared[1].
      writeFileSync(
        script,
        `import { readFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
const shared = new Int32Array(workerData.shared)
let empty = 0
parentPort.postMessage('ready')
while (Atomics.load(shared, 0) === 0) {
  let text
  try { text = readFileSync(workerData.path, 'utf8') } catch { continue }
  Atomics.add(shared, 1, 1)
  if (!/^\\d+\\n$/.test(text)) empty++
}
parentPort.postMessage({ empty })
`,
      )
      const shared = new Int32Array(new SharedArrayBuffer(8))
      const reader = new Worker(script, { workerData: { path: lockPath(), shared: shared.buffer } })
      const next = () => new Promise<unknown>(resolve => reader.once('message', resolve))
      await next() // the reader is polling

      // Cycle for a stretch of time, not a fixed count: file I/O is many times slower on Windows. Keep
      // going past that until there were enough cycles and the reader has seen the lock (capped, so
      // a reader that never does fails the test instead of hanging it).
      const start = Date.now()
      let cycles = 0
      let refused = 0
      while (Date.now() - start < 10_000 && (Date.now() - start < 1500 || cycles < 100 || Atomics.load(shared, 1) === 0)) {
        const release = acquireLock(home, 4242, () => false)
        if (release) release()
        else refused++
        cycles++
      }

      const done = next()
      Atomics.store(shared, 0, 1)
      const result = (await done) as { empty: number }
      await reader.terminate()
      expect(refused).toBe(0)
      expect(Atomics.load(shared, 1)).toBeGreaterThan(0)
      expect(result.empty).toBe(0)
    } finally {
      rmSync(readerDir, { recursive: true, force: true })
    }
  }, 15_000)

  test('a takeover in progress elsewhere is not interrupted', () => {
    writeFileSync(lockPath(), '999999\n')
    writeFileSync(`${lockPath()}.claim`, '5555\n')
    expect(acquireLock(home, 4242, () => false)).toBeNull()
    expect(readFileSync(lockPath(), 'utf8').trim()).toBe('999999')
    expect(existsSync(`${lockPath()}.claim`)).toBe(true)
  })

  test('the leftover of a takeover that died is ignored', () => {
    writeFileSync(lockPath(), '999999\n')
    const claim = `${lockPath()}.claim`
    writeFileSync(claim, '5555\n')
    const old = new Date(Date.now() - 60_000)
    utimesSync(claim, old, old)
    expect(acquireLock(home, 4242, () => false)).toBeFunction()
    expect(readFileSync(lockPath(), 'utf8').trim()).toBe('4242')
    expect(readdirSync(home)).toEqual(['update.lock'])
  })
})

describe('lockHeld', () => {
  const lockPath = () => join(home, 'update.lock')

  test('no lock file means no update is running', () => {
    expect(lockHeld(home)).toBe(false)
    expect(lockHeld(join(home, 'not', 'yet'))).toBe(false)
  })

  test('a lock held by a live pid is held', () => {
    writeFileSync(lockPath(), '999999\n')
    expect(lockHeld(home, () => true)).toBe(true)
  })

  test('a lock held by a dead pid is not held', () => {
    writeFileSync(lockPath(), '999999\n')
    expect(lockHeld(home, () => false)).toBe(false)
  })

  test('a lock with no pid is not held, and the liveness check is not asked', () => {
    const asked: number[] = []
    const alive = (pid: number) => !!asked.push(pid)
    writeFileSync(lockPath(), 'garbage')
    expect(lockHeld(home, alive)).toBe(false)
    writeFileSync(lockPath(), '')
    expect(lockHeld(home, alive)).toBe(false)
    expect(asked).toEqual([])
  })

  test('uses a real liveness check by default and sees a lock acquireLock took', () => {
    const release = acquireLock(home)!
    expect(lockHeld(home)).toBe(true)
    release()
    expect(lockHeld(home)).toBe(false)
  })

  test('changes nothing: a dead or pid-less lock is left where it is', () => {
    writeFileSync(lockPath(), '999999\n')
    lockHeld(home, () => false)
    expect(readFileSync(lockPath(), 'utf8')).toBe('999999\n')
    expect(readdirSync(home)).toEqual(['update.lock'])
  })
})
