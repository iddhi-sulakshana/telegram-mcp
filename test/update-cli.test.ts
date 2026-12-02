import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archiveName, TARGETS } from '../src/shared/release-targets'
import { VERSION } from '../src/shared/runtime'
import { updateCommand, updateStatusLines, type UpdateIO } from '../src/update/cli'
import type { GitHubDeps } from '../src/update/github'
import type { InstallDeps } from '../src/update/install'
import { readProgress, writeProgress } from '../src/update/state'

const NEW = '9.9.9'

function github(version = NEW): GitHubDeps & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    userAgent: 'tgmcp/test',
    fetcher: async url => {
      calls.push(url)
      const dl = `https://github.com/iddhi-sulakshana/telegram-mcp/releases/download/v${version}`
      return Response.json({
        tag_name: `v${version}`,
        html_url: `https://github.com/iddhi-sulakshana/telegram-mcp/releases/tag/v${version}`,
        published_at: '2026-12-01T00:00:00Z',
        draft: false,
        prerelease: false,
        assets: TARGETS.flatMap(t => [archiveName(t), `${archiveName(t)}.sha256`]).map(name => ({ name, browser_download_url: `${dl}/${name}`, size: 10 })),
      })
    },
  }
}

/** Enough of an install for everything up to the install itself; the install is runUpdate's own tests. */
function deps(o: { releaseBuild?: boolean; gh?: GitHubDeps } = {}): InstallDeps & { exe: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tgmcp-update-cli-'))
  const exe = join(dir, 'tgmcp')
  writeFileSync(exe, 'old tgmcp')
  const unused = () => {
    throw new Error('the install must not start')
  }
  return {
    exe,
    github: o.gh ?? github(),
    execPath: exe,
    platform: 'linux',
    home: join(dir, 'home'),
    triple: 'x86_64-unknown-linux-gnu',
    releaseBuild: o.releaseBuild ?? true,
    versions: { tgmcp: unused, app: unused },
    app: null,
    daemon: { probe: unused, status: unused, stopForUpdate: unused },
    restartApp: unused,
    writable: () => true,
    now: () => Date.now(),
    sleep: ms => Bun.sleep(ms),
    waitMs: 10,
  }
}

function io(o: Partial<UpdateIO> & { answer?: string } = {}): UpdateIO & { lines: string[]; asked: string[] } {
  const lines: string[] = []
  const asked: string[] = []
  return {
    lines,
    asked,
    isTTY: o.isTTY ?? true,
    ask: async q => {
      asked.push(q)
      return o.answer ?? 'n'
    },
    out: l => void lines.push(l),
    pendingDrafts: o.pendingDrafts ?? (async () => 2),
    deps: o.deps,
  }
}

describe('tgmcp update', () => {
  test('refuses without a TTY unless --yes', async () => {
    const d = deps()
    const t = io({ isTTY: false, deps: d })
    expect(await updateCommand([], t)).toBe(1)
    expect(t.lines.join('\n')).toContain('--yes')
    expect(t.asked).toEqual([])
    expect(readFileSync(d.exe, 'utf8')).toBe('old tgmcp')
  })

  test('a source build prints the git pull message and exits 1', async () => {
    const gh = github()
    for (const args of [[], ['--check'], ['--yes']]) {
      const t = io({ deps: deps({ releaseBuild: false, gh }) })
      expect(await updateCommand(args, t)).toBe(1)
      expect(t.lines.join('\n')).toContain('git pull')
    }
    expect(gh.calls).toEqual([])
  })

  test('--check prints the newer version and installs nothing', async () => {
    const d = deps()
    const t = io({ isTTY: false, deps: d })
    expect(await updateCommand(['--check'], t)).toBe(0)
    const text = t.lines.join('\n')
    expect(text).toContain(`tgmcp ${NEW} is out`)
    expect(text).toContain(`releases/tag/v${NEW}`)
    expect(t.asked).toEqual([])
    expect(readFileSync(d.exe, 'utf8')).toBe('old tgmcp')
    expect(existsSync(join(d.home, 'update.lock'))).toBe(false)
  })

  test('--check says so when this is the latest', async () => {
    const t = io({ deps: deps({ gh: github(VERSION) }) })
    expect(await updateCommand(['--check'], t)).toBe(0)
    expect(t.lines.join('\n')).toContain(`tgmcp ${VERSION} is the latest`)
  })

  test('n at the prompt installs nothing', async () => {
    const d = deps()
    const t = io({ answer: 'n', deps: d })
    expect(await updateCommand([], t)).toBe(0)
    expect(t.asked).toEqual([`Update to tgmcp ${NEW}? [y/N] `])
    expect(t.lines.join('\n')).toContain('Nothing was changed.')
    expect(readFileSync(d.exe, 'utf8')).toBe('old tgmcp')
    expect(existsSync(join(d.home, 'update.lock'))).toBe(false)
  })

  test('the prompt says what updating costs, with the drafts waiting now', async () => {
    const t = io({ answer: '', deps: deps(), pendingDrafts: async () => 3 })
    await updateCommand([], t)
    const text = t.lines.join('\n')
    expect(text).toContain(`releases/tag/v${NEW}`)
    expect(text).toContain(
      'Updating restarts the daemon: drafts waiting for approval are dropped (3 waiting now), and open Claude sessions reconnect by themselves but keep their old tgmcp until they restart.',
    )
  })

  test('the drafts count is left out when the daemon does not answer', async () => {
    const t = io({ answer: 'no', deps: deps(), pendingDrafts: async () => null })
    await updateCommand([], t)
    expect(t.lines.join('\n')).toContain('Updating restarts the daemon: drafts waiting for approval are dropped, and open Claude sessions')
  })

  test('from a checkout it says so without reading any secrets', async () => {
    let made = 0
    const t = io({})
    t.makeDeps = async () => {
      made++
      throw new Error('must not be called')
    }
    expect(await updateCommand(['--check'], t)).toBe(1)
    expect(t.lines.join('\n')).toContain('git pull')
    expect(made).toBe(0)
  })

  test('secrets that cannot be read are a message, not a crash', async () => {
    const t = io({})
    t.releaseBuild = true
    t.makeDeps = async () => {
      throw new Error('libsecret not available')
    }
    expect(await updateCommand(['--check'], t)).toBe(1)
    expect(t.lines.join('\n')).toContain('libsecret not available')
  })

  test('started by the daemon, an early failure is recorded for the app to show', async () => {
    const d = deps({
      gh: {
        userAgent: 'tgmcp/test',
        fetcher: async () => {
          throw new Error('network is unreachable')
        },
      },
    })
    const t = io({ isTTY: false, deps: d })
    expect(await updateCommand(['--yes', '--from-daemon', '--version', NEW], t)).toBe(1)
    const p = readProgress(d.home)
    expect(p?.phase).toBe('failed')
    expect(p?.message).toContain('network is unreachable')
    expect(p?.to).toBe(NEW)
  })

  test('a second update that fails early leaves the running update\'s progress alone', async () => {
    const d = deps({
      gh: {
        userAgent: 'tgmcp/test',
        fetcher: async () => {
          throw new Error('network is unreachable')
        },
      },
    })
    const running = { from: VERSION, to: NEW, phase: 'downloading' as const, message: 'Downloading…', startedAt: new Date().toISOString(), finishedAt: null, shown: false }
    writeProgress(d.home, running)
    // The first update holds the lock: this process is alive, so it counts.
    writeFileSync(join(d.home, 'update.lock'), `${process.pid}\n`)
    const t = io({ isTTY: false, deps: d })
    expect(await updateCommand(['--yes', '--from-daemon', '--version', NEW], t)).toBe(1)
    expect(readProgress(d.home)).toEqual(running)
  })

  test('started by the daemon, secrets that cannot be read are recorded too', async () => {
    const home = mkdtempSync(join(tmpdir(), 'tgmcp-update-cli-home-'))
    const t = io({ isTTY: false })
    t.releaseBuild = true
    t.home = home
    t.makeDeps = async () => {
      throw new Error('libsecret not available')
    }
    expect(await updateCommand(['--yes', '--from-daemon', '--version', NEW], t)).toBe(1)
    expect(readProgress(home)?.message).toContain('libsecret not available')
  })

  test('a --version that is not x.y.z is refused before anything else', async () => {
    const gh = github()
    const t = io({ deps: deps({ gh }) })
    expect(await updateCommand(['--version', 'latest'], t)).toBe(1)
    expect(gh.calls).toEqual([])
  })
})

describe('tgmcp status', () => {
  test('says when a newer release is out, and where to update', () => {
    const update = { current: '1.3.0', latest: { version: '1.4.0' } }
    expect(updateStatusLines(update, null, 'darwin')).toEqual(['update: tgmcp 1.4.0 is out: use Update in the menu bar app, or run `tgmcp update`.'])
    expect(updateStatusLines(update, null, 'win32')).toEqual(['update: tgmcp 1.4.0 is out: use Update in the tray app, or run `tgmcp update`.'])
    expect(updateStatusLines(update, null, 'linux')).toEqual(['update: tgmcp 1.4.0 is out: run `tgmcp update`.'])
  })

  test('shows the app version, and warns when it differs from the daemon', () => {
    const update = { current: '1.3.0', latest: null }
    expect(updateStatusLines(update, { kind: 'menubar', version: '1.3.0' }, 'darwin')).toEqual(['app: menubar 1.3.0'])
    expect(updateStatusLines(update, { kind: 'tray', version: '1.2.0' }, 'win32')).toEqual([
      'app: tray 1.2.0',
      'warning: the tray app is 1.2.0, the daemon is 1.3.0: update them together.',
    ])
  })

  test('an older daemon without the updater adds nothing', () => {
    expect(updateStatusLines(undefined, null, 'darwin')).toEqual([])
  })
})
