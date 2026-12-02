import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDaemon } from '../src/daemon/main'
import { DaemonClient } from '../src/mcp/daemon-client'
import { getPaths } from '../src/shared/paths'
import { archiveName, TARGETS } from '../src/shared/release-targets'
import { VERSION } from '../src/shared/runtime'
import type { GitHubDeps } from '../src/update/github'
import { writeProgress, type UpdateProgress } from '../src/update/state'
import { cleanBackupsAtStart } from '../src/daemon/updates'
import { existsSync, rmSync } from 'node:fs'
import { FakeTelegram, LEO } from './fake-telegram'

const NEW = '9.9.9'
const DL = `https://github.com/iddhi-sulakshana/telegram-mcp/releases/download/v${NEW}`

/** A GitHub that has one release, v9.9.9, with an archive and checksum for every platform. */
const github: GitHubDeps = {
  userAgent: 'tgmcp/test',
  idleTimeoutMs: 2_000,
  fetcher: async url => {
    if (url !== 'https://api.github.com/repos/iddhi-sulakshana/telegram-mcp/releases/latest') return new Response('no', { status: 404 })
    const assets = TARGETS.flatMap(t => [archiveName(t), `${archiveName(t)}.sha256`]).map(name => ({ name, browser_download_url: `${DL}/${name}`, size: 10 }))
    return Response.json({
      tag_name: `v${NEW}`,
      html_url: `https://github.com/iddhi-sulakshana/telegram-mcp/releases/tag/v${NEW}`,
      published_at: '2026-12-01T00:00:00Z',
      draft: false,
      prerelease: false,
      assets,
    })
  },
}

describe('the daemon and updates', () => {
  const paths = getPaths(mkdtempSync(join(tmpdir(), 'tgmcp-update-daemon-')))
  const spawned: string[] = []
  let stops = 0
  let d: Awaited<ReturnType<typeof createDaemon>>
  const req = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${d.port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${d.uiToken}`, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  beforeAll(async () => {
    writeFileSync(paths.config, JSON.stringify({ footer: '', chats: { leo: { id: LEO.id, name: LEO.name, type: 'user' } } }))
    d = await createDaemon({
      paths,
      port: 0,
      telegram: new FakeTelegram().add(LEO),
      log: () => {},
      pageBotToken: null,
      update: { github, releaseBuild: true, spawnUpdate: v => void spawned.push(v), onStopForUpdate: () => void stops++ },
    })
  })
  afterAll(() => d.stop())

  test('/ui/state carries the update view and the app version', async () => {
    const res = await req('GET', '/ui/state', undefined, { 'x-tgmcp-app': 'menubar/1.2.9' })
    const body = (await res.json()) as { update: { current: string; latest: unknown }; app: { kind: string; version: string; seenAt: string } | null }
    expect(body.update.current).toBe(VERSION)
    expect(body.app?.kind).toBe('menubar')
    expect(body.app?.version).toBe('1.2.9')
    expect(Number.isNaN(Date.parse(body.app!.seenAt))).toBe(false)
  })

  test('an app header that is not <menubar|tray>/<x.y.z> is ignored', async () => {
    await req('GET', '/ui/state', undefined, { 'x-tgmcp-app': 'tray/1.2.9' })
    await req('GET', '/ui/state', undefined, { 'x-tgmcp-app': 'evil/9.9.9' })
    await req('GET', '/ui/state', undefined, { 'x-tgmcp-app': 'tray/latest' })
    const body = (await (await req('GET', '/ui/state')).json()) as { app: { kind: string; version: string } | null }
    expect(body.app).toMatchObject({ kind: 'tray', version: '1.2.9' })
  })

  test('GET /ui/update is the update view, and changes nothing', async () => {
    const res = await req('GET', '/ui/update')
    expect(res.status).toBe(200)
    expect(((await res.json()) as { current: string }).current).toBe(VERSION)
  })

  test('/status carries the update view and the app version, for tgmcp status and the updater', async () => {
    const res = await fetch(`http://127.0.0.1:${d.port}/status`, { headers: { authorization: `Bearer ${d.token}` } })
    const body = (await res.json()) as { update: { current: string }; app: { version: string } | null; approvalsWaiting: number }
    expect(body.update.current).toBe(VERSION)
    expect(body.app?.version).toBe('1.2.9')
    // `tgmcp update` says how many drafts a restart would drop.
    expect(body.approvalsWaiting).toBe(0)
  })

  test('install refuses a version that is not the latest known newer release', async () => {
    // Nothing known yet: no check has run.
    expect((await req('POST', '/ui/update/install', { version: NEW })).status).toBe(409)
    const checked = (await (await req('POST', '/ui/update/check')).json()) as { latest: { version: string } | null }
    expect(checked.latest?.version).toBe(NEW)
    for (const version of ['9.9.8', VERSION, '', 42, null]) {
      expect((await req('POST', '/ui/update/install', { version })).status).toBe(409)
    }
    expect((await req('POST', '/ui/update/install', 'not an object')).status).toBe(409)
    expect(spawned).toEqual([])
  })

  test('install spawns the updater with the version', async () => {
    await req('POST', '/ui/update/check')
    const res = await req('POST', '/ui/update/install', { version: NEW })
    expect(res.status).toBe(202)
    expect(spawned).toEqual([NEW])
    spawned.length = 0
  })

  test('install while update.lock is held returns 423 with the progress', async () => {
    const progress: UpdateProgress = { from: VERSION, to: NEW, phase: 'downloading', message: 'Downloading…', startedAt: new Date().toISOString(), finishedAt: null, shown: false }
    writeProgress(paths.home, progress)
    writeFileSync(join(paths.home, 'update.lock'), `${process.pid}\n`)
    try {
      const res = await req('POST', '/ui/update/install', { version: NEW })
      expect(res.status).toBe(423)
      const body = (await res.json()) as { progress: UpdateProgress | null }
      expect(body.progress?.phase).toBe('downloading')
      expect(spawned).toEqual([])
    } finally {
      Bun.file(join(paths.home, 'update.lock')).unlink()
    }
  })

  test('seen marks a version announced, so it is announced once', async () => {
    await req('POST', '/ui/update/check')
    const before = (await (await req('GET', '/ui/state')).json()) as { update: { announce: boolean } }
    expect(before.update.announce).toBe(true)
    expect((await req('POST', '/ui/update/seen', { version: NEW })).status).toBe(200)
    const after = (await (await req('GET', '/ui/state')).json()) as { update: { announce: boolean } }
    expect(after.update.announce).toBe(false)
  })

  test('seen with progress marks a finished update shown', async () => {
    writeProgress(paths.home, { from: '1.0.0', to: VERSION, phase: 'done', message: `Updated to tgmcp ${VERSION}.`, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), shown: false })
    expect((await req('POST', '/ui/update/seen', { progress: true })).status).toBe(200)
    const after = (await (await req('GET', '/ui/state')).json()) as { update: { progress: { shown: boolean } | null } }
    expect(after.update.progress?.shown).toBe(true)
  })

  test('stop-for-update answers 202 and then calls onStopForUpdate', async () => {
    const res = await req('POST', '/admin/update/stop')
    expect(res.status).toBe(202)
    expect(stops).toBe(0)
    await Bun.sleep(300)
    expect(stops).toBe(1)
  })

  test('no MCP tool output mentions updates', async () => {
    await req('POST', '/ui/update/check')
    const session = new DaemonClient({
      target: () => ({ url: `ws://127.0.0.1:${d.port}/bridge`, token: d.token }),
      sessionId: 's_updt0001',
      label: 'test',
      channel: false,
      log: () => {},
    })
    session.start()
    try {
      const { result } = await session.call('telegram_status', {})
      expect(result.text).not.toContain(NEW)
      expect(result.text).not.toContain('is out')
    } finally {
      session.close()
    }
  })
})

describe('Windows backups at start', () => {
  test('kept while an update holds the lock, removed otherwise', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tgmcp-old-'))
    const exe = join(dir, 'tgmcp.exe')
    for (const f of ['tgmcp.exe.old', 'TelegramMCPTray.exe.old']) writeFileSync(join(dir, f), 'old')
    writeFileSync(join(dir, 'update.lock'), `${process.pid}\n`)
    cleanBackupsAtStart(dir, exe, 'win32')
    expect(existsSync(join(dir, 'tgmcp.exe.old'))).toBe(true)
    rmSync(join(dir, 'update.lock'))
    cleanBackupsAtStart(dir, exe, 'win32')
    expect(existsSync(join(dir, 'tgmcp.exe.old'))).toBe(false)
    expect(existsSync(join(dir, 'TelegramMCPTray.exe.old'))).toBe(false)
  })
})
