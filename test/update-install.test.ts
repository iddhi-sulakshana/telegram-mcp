import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { TARGETS, TRAY_EXE, archiveName } from '../src/shared/release-targets'
import { VERSION } from '../src/shared/runtime'
import type { GitHubDeps } from '../src/update/github'
import { daemonLink, runUpdate, type DaemonLink, type InstallDeps } from '../src/update/install'
import { findInstalledApp, jobRunning, splitCommandLine, type InstalledApp } from '../src/update/platform'
import { UPDATE_REPO } from '../src/update/release'
import type { VersionReader } from '../src/update/stage'
import { acquireLock, lockHeld, readProgress, writeProgress, type UpdatePhase, type UpdateProgress } from '../src/update/state'

const onWindows = process.platform === 'win32'
// The host's own archive format (R5): the zip and the tray on Windows; elsewhere the macOS layout,
// a .tar.xz with an app bundle, which stages the same on Linux. `platform` below matches it, so the
// whole flow (app included) runs on every CI runner.
const TRIPLE = onWindows ? 'x86_64-pc-windows-msvc' : 'aarch64-apple-darwin'
const PLATFORM: NodeJS.Platform = onWindows ? 'win32' : 'darwin'
const NEW = '9.9.9'
const APP = 'Telegram MCP.app'
const API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`
const DOWNLOAD = `https://github.com/${UPDATE_REPO}/releases/download/v${NEW}`
const ARCHIVE = archiveName(TARGETS.find(t => t.triple === TRIPLE)!)
const BRIDGE_TOKEN = 'bridge-token'
const UI_TOKEN = 'ui-token'
// The tar stageArchive uses: on Windows only System32's writes zip files, and on macOS Homebrew's can come first.
const TAR = onWindows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : process.platform === 'darwin' ? '/usr/bin/tar' : 'tar'

let base: string
let bin: string
let home: string
const servers: ReturnType<typeof Bun.serve>[] = []

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'tgmcp-update-install-'))
  bin = join(base, 'bin')
  home = join(base, 'home')
  mkdirSync(bin)
})
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true)
  rmSync(base, { recursive: true, force: true })
})

const read = (path: string) => readFileSync(path, 'utf8')
const exe = () => join(bin, onWindows ? 'tgmcp.exe' : 'tgmcp')
const appPath = () => (onWindows ? join(bin, TRAY_EXE) : join(base, 'Applications', APP))
const backup = (path: string) => `${path}${onWindows ? '.old' : '.previous'}`
/** The app's version: a bundle's Info.plist holds it here, the tray file is it. */
const appText = (path: string) => read(statSync(path).isDirectory() ? join(path, 'Contents', 'Info.plist') : path).trim()
const workFolders = () => readdirSync(bin).filter(n => n.startsWith('.tgmcp-update-'))

/** What the installed copy holds before the update: tgmcp, and the app (a bundle, or the tray beside tgmcp). */
function installOld(): InstalledApp {
  writeFileSync(exe(), 'old tgmcp')
  if (onWindows) {
    writeFileSync(appPath(), VERSION)
  } else {
    mkdirSync(join(appPath(), 'Contents'), { recursive: true })
    writeFileSync(join(appPath(), 'Contents', 'Info.plist'), VERSION)
  }
  return { kind: onWindows ? 'tray' : 'menubar', path: appPath(), running: true }
}

/** The release archive, laid out as scripts/release.ts packs it. */
function releaseArchive(): Buffer {
  const src = join(base, 'release-src')
  const dir = join(src, `tgmcp-${TRIPLE}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, onWindows ? 'tgmcp.exe' : 'tgmcp'), `tgmcp ${NEW} (release build)\n`)
  for (const doc of ['README.md', 'LICENSE', 'CHANGELOG.md']) writeFileSync(join(dir, doc), doc)
  if (onWindows) {
    writeFileSync(join(dir, TRAY_EXE), NEW)
  } else {
    mkdirSync(join(dir, APP, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(dir, APP, 'Contents', 'Info.plist'), NEW)
    writeFileSync(join(dir, APP, 'Contents', 'MacOS', 'TelegramMCPBar'), 'bar')
  }
  const out = join(base, ARCHIVE)
  const args = onWindows ? ['-a', '-cf', out, `tgmcp-${TRIPLE}`] : ['-cJf', out, `tgmcp-${TRIPLE}`]
  // COPYFILE_DISABLE keeps macOS's tar from adding "._" members for extended attributes.
  const r = spawnSync(TAR, args, { cwd: src, encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } })
  if (r.status !== 0) throw new Error(`tar failed: ${r.stderr}`)
  return readFileSync(out)
}

/** GitHub, as the fetcher sees it: the latest release, its archive and its .sha256. Records every URL asked for. */
function fakeGitHub(o: { tag?: string; digest?: string; onArchive?: () => void } = {}) {
  const archive = releaseArchive()
  const digest = o.digest ?? createHash('sha256').update(archive).digest('hex')
  const release = {
    tag_name: o.tag ?? `v${NEW}`,
    html_url: `https://github.com/${UPDATE_REPO}/releases/tag/v${NEW}`,
    published_at: '2026-12-01T00:00:00Z',
    draft: false,
    prerelease: false,
    assets: [
      { name: ARCHIVE, browser_download_url: `${DOWNLOAD}/${ARCHIVE}`, size: archive.length },
      { name: `${ARCHIVE}.sha256`, browser_download_url: `${DOWNLOAD}/${ARCHIVE}.sha256`, size: 100 },
    ],
  }
  const calls: string[] = []
  const deps: GitHubDeps = {
    userAgent: 'tgmcp/test',
    fetcher: async url => {
      calls.push(url)
      if (url === API) return Response.json(release)
      if (url === `${DOWNLOAD}/${ARCHIVE}`) {
        o.onArchive?.()
        return new Response(archive)
      }
      if (url === `${DOWNLOAD}/${ARCHIVE}.sha256`) return new Response(`${digest}  ${ARCHIVE}\n`)
      return new Response('not found', { status: 404 })
    },
  }
  return { deps, calls }
}

/**
 * A daemon serving what the real one will: the open /health, /status with `token`
 * ({ update: { current }, app }), and /admin/update/stop with `ui-token`. With `comesBack`, a stop
 * brings it back on the new version `afterMs` later, as launchd or the tray would.
 */
function stubDaemon(o: { comesBack: boolean; afterMs: number; app: InstalledApp | null }) {
  const state = {
    version: VERSION,
    app: o.app?.running ? { kind: o.app.kind, version: VERSION, seenAt: '2026-12-01T00:00:00Z' } : null,
    stops: 0,
  }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url)
      const auth = req.headers.get('authorization')
      if (url.pathname === '/health') return Response.json({ ok: true, service: 'telegram-mcp' })
      if (url.pathname === '/status' && req.method === 'GET') {
        if (auth !== `Bearer ${BRIDGE_TOKEN}`) return new Response('unauthorized\n', { status: 401 })
        return Response.json({ pid: 1, update: { current: state.version }, app: state.app })
      }
      if (url.pathname === '/ui/update' && req.method === 'GET') {
        if (auth !== `Bearer ${UI_TOKEN}`) return new Response('forbidden\n', { status: 403 })
        return Response.json({ current: state.version })
      }
      if (url.pathname === '/admin/update/stop' && req.method === 'POST') {
        if (auth !== `Bearer ${UI_TOKEN}`) return new Response('forbidden\n', { status: 403 })
        state.stops++
        if (o.comesBack) setTimeout(() => (state.version = NEW), o.afterMs)
        return Response.json({ ok: true }, { status: 202 })
      }
      return new Response('not found\n', { status: 404 })
    },
  })
  servers.push(server)
  return { state, port: server.port!, link: daemonLink(server.port!, BRIDGE_TOKEN, UI_TOKEN) }
}

const versions: VersionReader = { tgmcp: read, app: appText }

interface Setup {
  deps: InstallDeps
  calls: string[]
  restarts: string[]
  daemon: ReturnType<typeof stubDaemon>
}

/** An installed old version, a fake GitHub with 9.9.9, and a daemon and app that come back unless told otherwise. */
function setup(
  o: {
    daemonComesBack?: boolean
    appComesBack?: boolean
    /** How long after being restarted each comes back. */
    afterMs?: { daemon: number; app: number }
    appRunning?: boolean
    github?: Parameters<typeof fakeGitHub>[0]
    deps?: Partial<InstallDeps>
  } = {},
): Setup {
  const app = { ...installOld(), running: o.appRunning ?? true }
  const gh = fakeGitHub(o.github)
  const daemon = stubDaemon({ comesBack: o.daemonComesBack ?? true, afterMs: o.afterMs?.daemon ?? 0, app })
  const restarts: string[] = []
  const deps: InstallDeps = {
    github: gh.deps,
    execPath: exe(),
    platform: PLATFORM,
    home,
    triple: TRIPLE,
    releaseBuild: true,
    versions,
    app,
    daemon: daemon.link,
    restartApp(a) {
      restarts.push(a.path)
      if (o.appComesBack ?? true) {
        setTimeout(() => (daemon.state.app = { kind: a.kind, version: NEW, seenAt: new Date().toISOString() }), o.afterMs?.app ?? 0)
      }
    },
    writable: () => true,
    now: () => Date.now(),
    sleep: ms => Bun.sleep(Math.min(ms, 50)),
    waitMs: 2000,
    ...o.deps,
  }
  return { deps, calls: gh.calls, restarts, daemon }
}

/** Runs the update, keeping the phase update.json was in each time it printed a line. */
async function run(s: Setup, version: string | null = NEW) {
  const phases: (UpdatePhase | undefined)[] = []
  const result = await runUpdate({ version, deps: s.deps, progress: true, out: () => phases.push(readProgress(home)?.phase) })
  return { ...result, phases: phases.filter((p, i) => p !== phases[i - 1]) }
}

/** Nothing installed changed: the old tgmcp and app, no backups, no work folder left. */
function untouched() {
  expect(read(exe())).toBe('old tgmcp')
  expect(appText(appPath())).toBe(VERSION)
  expect(existsSync(backup(exe()))).toBe(false)
  expect(existsSync(backup(appPath()))).toBe(false)
  expect(workFolders()).toEqual([])
}

const appName = onWindows ? 'tray app' : 'menu bar app'
const kept = () => `The old version is kept as ${backup(exe())} and ${backup(appPath())}.`

describe('runUpdate', () => {
  test('updates tgmcp and the app and waits for both', async () => {
    let workDuringDownload: string[] = []
    // Each takes a few polls to come back, the app well after the daemon: the update has to wait for both.
    const s = setup({ afterMs: { daemon: 200, app: 500 }, github: { onArchive: () => (workDuringDownload = workFolders()) } })
    // What a crashed update would leave behind.
    mkdirSync(join(bin, '.tgmcp-update-crashed'))
    writeFileSync(join(bin, '.tgmcp-update-crashed', ARCHIVE), 'half')
    const r = await run(s)

    expect(r).toMatchObject({ ok: true, message: `Updated to tgmcp ${NEW}.` })
    expect(read(exe())).toBe(`tgmcp ${NEW} (release build)\n`)
    expect(appText(appPath())).toBe(NEW)
    expect(read(backup(exe()))).toBe('old tgmcp')
    expect(appText(backup(appPath()))).toBe(VERSION)
    // Downloaded next to tgmcp, so the swap is a rename; the crashed one's folder gone first, and this one's afterwards.
    expect(workDuringDownload.length).toBe(1)
    expect(workDuringDownload).not.toContain('.tgmcp-update-crashed')
    expect(workFolders()).toEqual([])

    expect(s.daemon.state.stops).toBe(1)
    expect(s.restarts).toEqual([appPath()])
    expect(r.phases).toEqual(['checking', 'downloading', 'verifying', 'installing', 'restarting'])
    expect(readProgress(home)).toMatchObject({ from: VERSION, to: NEW, phase: 'done', message: `Updated to tgmcp ${NEW}.`, shown: false })
    expect(readProgress(home)?.finishedAt).not.toBeNull()
    expect(lockHeld(home)).toBe(false)
  })

  test('reports a daemon that did not come back', async () => {
    const s = setup({ daemonComesBack: false })
    const r = await run(s)

    const message = `tgmcp ${NEW} is installed, but the daemon didn't come back. Start it again with \`tgmcp daemon\`. ${kept()}`
    expect(r).toMatchObject({ ok: false, message })
    expect(readProgress(home)).toMatchObject({ phase: 'failed', message })
    // No rollback: the new files stay, the old ones are kept beside them.
    expect(read(exe())).toBe(`tgmcp ${NEW} (release build)\n`)
    expect(read(backup(exe()))).toBe('old tgmcp')
    expect(appText(backup(appPath()))).toBe(VERSION)
    expect(workFolders()).toEqual([])
    expect(lockHeld(home)).toBe(false)
  })

  test('reports an app that did not come back', async () => {
    const s = setup({ appComesBack: false })
    const r = await run(s)

    const message = `tgmcp ${NEW} is installed and the daemon runs it, but the ${appName} didn't come back. Start it with \`tgmcp menubar\`. ${kept()}`
    expect(r).toMatchObject({ ok: false, message })
    expect(readProgress(home)).toMatchObject({ phase: 'failed', message })
    expect(appText(appPath())).toBe(NEW)
    expect(appText(backup(appPath()))).toBe(VERSION)
  })

  test("a poll that gets no answer doesn't undo what was seen", async () => {
    let polls = 0
    // Up before the swap, back on the new version at the first poll after the stop, then no answer at all.
    const quiet: DaemonLink = {
      probe: async () => 'up',
      status: async () => (++polls === 1 ? { version: NEW, app: null } : null),
      stopForUpdate: async () => true,
    }
    const s = setup({ appComesBack: false, deps: { daemon: quiet, waitMs: 300 } })
    const r = await run(s)

    expect(polls).toBeGreaterThan(1)
    expect(r.message).toBe(`tgmcp ${NEW} is installed and the daemon runs it, but the ${appName} didn't come back. Start it with \`tgmcp menubar\`. ${kept()}`)
  })

  test("doesn't restart or wait for an app that wasn't running", async () => {
    const s = setup({ appRunning: false, appComesBack: false, afterMs: { daemon: 200, app: 0 } })
    const r = await run(s)

    expect(r).toMatchObject({ ok: true, message: `Updated to tgmcp ${NEW}.` })
    expect(s.restarts).toEqual([])
    // Still replaced: the two update together.
    expect(appText(appPath())).toBe(NEW)
  })

  test("a daemon that isn't running is neither stopped nor waited for, and nor is the app", async () => {
    let stops = 0
    const down: DaemonLink = {
      probe: async () => 'down',
      status: async () => null,
      stopForUpdate: async () => {
        stops++
        return true
      },
    }
    // A long wait would time the test out: there must be none.
    const s = setup({ appComesBack: false, deps: { daemon: down, waitMs: 60_000 } })
    const r = await run(s)

    expect(r).toMatchObject({ ok: true, message: `Updated to tgmcp ${NEW}. The daemon isn't running: start it with \`tgmcp daemon\`.` })
    expect(stops).toBe(0)
    // The app still restarts on its new files; it just can't be seen without a daemon.
    expect(s.restarts).toEqual([appPath()])
    expect(read(exe())).toBe(`tgmcp ${NEW} (release build)\n`)
    expect(readProgress(home)?.phase).toBe('done')
  })

  test('an app that could not be restarted is reported without waiting for it', async () => {
    // A long wait would time the test out: only the daemon, which comes back at once, is waited for.
    const s = setup({
      deps: {
        waitMs: 60_000,
        restartApp: () => {
          throw new Error('no Run value')
        },
      },
    })
    const r = await run(s)

    expect(r).toMatchObject({
      ok: false,
      message: `tgmcp ${NEW} is installed and the daemon runs it, but the ${appName} didn't come back. Start it with \`tgmcp menubar\`. ${kept()}`,
    })
    expect(s.daemon.state.stops).toBe(1)
  })

  test('a daemon that refuses to stop is reported as still running the old version', async () => {
    const s = setup()
    // Its tokens work (a wrong ui-token is refused before the swap); it just won't stop, say an error on its side.
    s.deps.daemon = { ...s.daemon.link, stopForUpdate: async () => false }
    const r = await run(s)

    const restart = onWindows
      ? 'Stop it and run `tgmcp daemon` again.'
      : 'Restart it with `tgmcp restart`, or if it runs in a terminal, stop it and run `tgmcp daemon` again.'
    expect(r).toMatchObject({
      ok: false,
      message: `tgmcp ${NEW} is installed, but the running daemon didn't stop, so it still runs the old version. ${restart} ${kept()}`,
    })
    expect(s.daemon.state.stops).toBe(0)
    expect(read(exe())).toBe(`tgmcp ${NEW} (release build)\n`)
    expect(readProgress(home)?.phase).toBe('failed')
  })

  test.each([
    ['refuses our token', BRIDGE_TOKEN.toUpperCase(), UI_TOKEN],
    ['gets no token', null, UI_TOKEN],
    ['gets no ui-token', BRIDGE_TOKEN, null],
    ['refuses our ui-token', BRIDGE_TOKEN, 'not-the-ui-token'],
  ])('refuses before the swap when the daemon answers but %s', async (_what, token, uiToken) => {
    const s = setup()
    s.deps.daemon = daemonLink(s.daemon.port, token, uiToken)
    const r = await run(s)

    expect(r.ok).toBe(false)
    expect(r.message).toContain("can't reach it with its settings")
    expect(r.message).toContain('TELEGRAM_MCP_SECRET_STORE')
    expect(r.message).toContain('Nothing was changed.')
    // Refused before GitHub is asked: there is nothing to download for.
    expect(s.calls).toEqual([])
    expect(s.daemon.state.stops).toBe(0)
    untouched()
  })

  test('refuses at the swap a daemon that became unreachable during the download', async () => {
    let probes = 0
    const s = setup()
    const real = s.daemon.link
    // Reachable at the start, not any more when it counts.
    s.deps.daemon = { ...real, probe: async () => (++probes === 1 ? real.probe() : 'unreachable') }
    const r = await run(s)

    expect(probes).toBe(2)
    expect(r.ok).toBe(false)
    expect(r.message).toContain("can't reach it with its settings")
    expect(s.calls).toContain(`${DOWNLOAD}/${ARCHIVE}`)
    untouched()
  })

  test('a daemon that answers /health too slowly is not taken for none', async () => {
    const slow = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Promise<Response>(() => {}) })
    servers.push(slow)
    expect(await daemonLink(slow.port!, BRIDGE_TOKEN, UI_TOKEN, 200).probe()).toBe('unreachable')
    const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') })
    const port = closed.port!
    closed.stop(true)
    expect(await daemonLink(port, BRIDGE_TOKEN, UI_TOKEN, 200).probe()).toBe('down')
  })

  test('an app opened during the download is restarted and waited for', async () => {
    const s = setup({ appRunning: false, deps: { appRunning: () => true } })
    const r = await run(s)

    expect(r).toMatchObject({ ok: true, message: `Updated to tgmcp ${NEW}.` })
    expect(s.restarts).toEqual([s.deps.app!.path])
  })

  test('an app that fails to launch, with no daemon running, is reported at once', async () => {
    const s = setup()
    const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') })
    const port = closed.port!
    closed.stop(true)
    s.deps.daemon = daemonLink(port, BRIDGE_TOKEN, UI_TOKEN)
    s.deps.restartApp = async () => {
      throw new Error('spawn ENOENT')
    }
    const r = await run(s)

    expect(r.ok).toBe(false)
    expect(r.message).toContain("didn't come back")
  })

  test('refuses a source build', async () => {
    const s = setup({ deps: { releaseBuild: false } })
    const r = await run(s)

    expect(r.ok).toBe(false)
    expect(r.message).toContain('git pull')
    expect(s.calls).toEqual([])
    untouched()
    expect(readProgress(home)).toMatchObject({ phase: 'failed', message: r.message })
  })

  test('refuses an unwritable install folder', async () => {
    const s = setup({ deps: { writable: dir => dir !== bin } })
    const r = await run(s)

    expect(r.ok).toBe(false)
    expect(r.message).toContain(`tgmcp is in ${bin}`)
    expect(s.calls).toEqual([])
    untouched()
  })

  test('refuses an unwritable app folder', async () => {
    const s = setup()
    // On Windows the tray sits beside tgmcp.exe; one in a folder of its own keeps this case apart from the one above.
    const app = s.deps.app!
    if (onWindows) {
      app.path = join(base, 'Tray', TRAY_EXE)
      mkdirSync(dirname(app.path))
      writeFileSync(app.path, VERSION)
    }
    s.deps.writable = dir => dir !== dirname(app.path)
    const r = await run(s)

    expect(r.ok).toBe(false)
    expect(r.message).toContain(`the ${appName} is in ${dirname(app.path)}`)
    expect(s.calls).toEqual([])
    untouched()
    expect(appText(app.path)).toBe(VERSION)
  })

  test('refuses when the release is not newer', async () => {
    const s = setup({ github: { tag: `v${VERSION}` } })
    const r = await run(s, null)

    expect(r.ok).toBe(false)
    expect(r.message).toContain(`tgmcp ${VERSION} is up to date`)
    expect(s.calls).toEqual([API])
    untouched()
  })

  test('refuses a version other than the latest', async () => {
    const s = setup()
    const r = await run(s, '9.9.8')

    expect(r.ok).toBe(false)
    expect(r.message).toContain('9.9.8')
    expect(r.message).toContain(`the latest release is ${NEW}`)
    expect(s.calls).toEqual([API])
    untouched()
  })

  test("a second update while one runs is refused with the first's progress", async () => {
    const s = setup()
    const first: UpdateProgress = {
      from: VERSION,
      to: NEW,
      phase: 'downloading',
      message: `Downloading tgmcp ${NEW}…`,
      startedAt: '2026-12-01T00:00:00.000Z',
      finishedAt: null,
      shown: false,
    }
    writeProgress(home, first)
    const release = acquireLock(home)!
    try {
      const r = await run(s)
      expect(r).toMatchObject({ ok: false, message: `An update to tgmcp ${NEW} is already running: Downloading tgmcp ${NEW}…` })
      expect(s.calls).toEqual([])
      // The first one's progress, and its lock, are left alone.
      expect(readProgress(home)).toEqual(first)
      expect(lockHeld(home)).toBe(true)
      untouched()
    } finally {
      release()
    }
  })

  test('the checksum mismatch leaves everything untouched', async () => {
    const s = setup({ github: { digest: 'a'.repeat(64) } })
    const r = await run(s)

    expect(r.ok).toBe(false)
    expect(r.message).toContain('Checksum mismatch')
    expect(r.message).toContain('Nothing was changed.')
    untouched()
    expect(s.daemon.state.stops).toBe(0)
    expect(s.restarts).toEqual([])
    expect(readProgress(home)).toMatchObject({ phase: 'failed', message: r.message })
    expect(lockHeld(home)).toBe(false)
  })
})

describe('platform helpers', () => {
  test('splitCommandLine reads what the tray writes in its Run value (tray/Core/CommandLine.cs)', () => {
    expect(splitCommandLine('"C:\\Program Files\\T\\TelegramMCPTray.exe" --home "C:\\Users\\Ann Lee\\x" --port 47901')).toEqual([
      'C:\\Program Files\\T\\TelegramMCPTray.exe',
      '--home',
      'C:\\Users\\Ann Lee\\x',
      '--port',
      '47901',
    ])
    // The cases CommandLineTests.cs quotes, read back.
    expect(splitCommandLine('x "C:\\dir with space\\\\" C:\\plain\\ "say \\"hi\\"" ""')).toEqual(['x', 'C:\\dir with space\\', 'C:\\plain\\', 'say "hi"', ''])
    expect(splitCommandLine('  a\tb  ')).toEqual(['a', 'b'])
    expect(splitCommandLine('')).toEqual([])
  })

  test('jobRunning: a live process, not just a loaded job', () => {
    expect(jobRunning('com.telegram-mcp.menubar = {\n\tactive count = 1\n\tstate = running\n\tpid = 4242\n}')).toBe(true)
    expect(jobRunning('com.telegram-mcp.menubar = {\n\tactive count = 0\n\tstate = not running\n\tlast exit code = 0\n}')).toBe(false)
  })
})

describe('findInstalledApp', () => {
  test('an existing menu bar plist that cannot be read is an error, not "no app"', () => {
    const base = mkdtempSync(join(tmpdir(), 'tgmcp-plist-'))
    const plist = join(base, 'menubar.plist')
    writeFileSync(plist, 'not a plist at all')
    expect(() => findInstalledApp(join(base, 'tgmcp'), 'darwin', plist)).toThrow(/menu bar app/)
    // No plist at all is still "no app".
    expect(findInstalledApp(join(base, 'tgmcp'), 'darwin', join(base, 'none.plist'))).toBeNull()
  })

  test('the tray next to tgmcp.exe on Windows', () => {
    const tgmcp = join(bin, 'tgmcp.exe')
    expect(findInstalledApp(tgmcp, 'win32')).toBeNull()
    writeFileSync(join(bin, TRAY_EXE), 'not a real exe')
    // This file can't run, so it can't say it is running.
    expect(findInstalledApp(tgmcp, 'win32')).toEqual({ kind: 'tray', path: join(bin, TRAY_EXE), running: false })
  })

  test('nothing on Linux', () => {
    writeFileSync(join(bin, TRAY_EXE), 'not a real exe')
    expect(findInstalledApp(join(bin, 'tgmcp'), 'linux')).toBeNull()
  })

  test.skipIf(process.platform !== 'darwin')('the bundle the menu bar plist runs, on macOS (plutil is macOS only)', () => {
    const bundle = join(base, 'Applications', 'Telegram & MCP.app')
    mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(bundle, 'Contents', 'MacOS', 'TelegramMCPBar'), 'bar')
    const plist = join(base, 'menubar.plist')
    const plistFor = (path: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.telegram-mcp.menubar</string>
  <key>ProgramArguments</key><array><string>${path.replace(/&/g, '&amp;')}</string></array>
</dict></plist>
`
    expect(findInstalledApp(exe(), 'darwin', plist)).toBeNull()
    writeFileSync(plist, plistFor(join(bundle, 'Contents', 'MacOS', 'TelegramMCPBar')))
    expect(findInstalledApp(exe(), 'darwin', plist)).toMatchObject({ kind: 'menubar', path: bundle })
    // A plist that runs something else, or an app that is gone, is no app to update.
    writeFileSync(plist, plistFor('/usr/bin/true'))
    expect(findInstalledApp(exe(), 'darwin', plist)).toBeNull()
    rmSync(bundle, { recursive: true })
    writeFileSync(plist, plistFor(join(bundle, 'Contents', 'MacOS', 'TelegramMCPBar')))
    expect(findInstalledApp(exe(), 'darwin', plist)).toBeNull()
  })
})
