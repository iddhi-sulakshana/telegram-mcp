import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { TRAY_EXE } from '../src/shared/release-targets'
import { checkStagedVersions, stageArchive, verifyChecksum, type Staged, type VersionReader } from '../src/update/stage'

const MAC = 'aarch64-apple-darwin'
const LINUX = 'x86_64-unknown-linux-gnu'
const WIN = 'x86_64-pc-windows-msvc'
const onWindows = process.platform === 'win32'
const APP = 'Telegram MCP.app'

// The tar stageArchive uses: on Windows only System32's reads zip files, and on macOS Homebrew's can come first.
const TAR = onWindows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : process.platform === 'darwin' ? '/usr/bin/tar' : 'tar'

let base: string
let work: string
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'tgmcp-update-stage-'))
  work = join(base, 'work')
  mkdirSync(work)
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

function tar(args: string[], cwd: string) {
  const r = spawnSync(TAR, args, { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`tar ${args.join(' ')} failed: ${r.stderr}`)
}

/** A release archive for `triple`, built the way the release script lays one out, in the host's real format (R5). */
function releaseArchive(triple: string): string {
  const src = join(base, `src-${triple}`)
  const dir = join(src, `tgmcp-${triple}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, triple === WIN ? 'tgmcp.exe' : 'tgmcp'), 'binary')
  for (const doc of ['README.md', 'LICENSE', 'CHANGELOG.md']) writeFileSync(join(dir, doc), doc)
  if (triple === WIN) writeFileSync(join(dir, TRAY_EXE), 'tray')
  if (triple === MAC) {
    mkdirSync(join(dir, APP, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(dir, APP, 'Contents', 'Info.plist'), 'plist')
    writeFileSync(join(dir, APP, 'Contents', 'MacOS', 'TelegramMCPBar'), 'bar')
    // A link that stays inside the bundle, as a real .app may have.
    if (!onWindows) symlinkSync('MacOS', join(dir, APP, 'Contents', 'Current'))
  }
  const archive = join(base, onWindows ? `${triple}.zip` : `${triple}.tar.xz`)
  if (onWindows) tar(['-a', '-cf', archive, `tgmcp-${triple}`], src)
  else tar(['-cJf', archive, `tgmcp-${triple}`], src)
  return archive
}

interface Member {
  name: string
  kind?: 'file' | 'dir' | 'symlink' | 'hardlink'
  link?: string
}

/** A bare ustar archive, so the tests can name members (`../evil`, `/abs`) that `tar -c` won't write. */
function craft(members: Member[]): string {
  const flags = { file: '0', dir: '5', symlink: '2', hardlink: '1' }
  const blocks: Buffer[] = []
  for (const m of members) {
    const kind = m.kind ?? 'file'
    const data = kind === 'file' ? Buffer.from('x') : Buffer.alloc(0)
    const head = Buffer.alloc(512)
    if (m.name.length > 100) throw new Error(`name too long for a ustar header: ${m.name}`)
    head.write(m.name, 0, 'latin1')
    head.write(kind === 'dir' ? '0000755\0' : '0000644\0', 100)
    head.write('0000000\0', 108)
    head.write('0000000\0', 116)
    head.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124)
    head.write('00000000000\0', 136)
    head.write('        ', 148)
    head.write(flags[kind], 156)
    head.write(m.link ?? '', 157, 'latin1')
    head.write('ustar\0', 257)
    head.write('00', 263)
    const sum = head.reduce((a, b) => a + b, 0)
    head.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
    blocks.push(head, data, Buffer.alloc(data.length === 0 ? 0 : 512 - data.length))
  }
  blocks.push(Buffer.alloc(1024))
  const path = join(base, `crafted-${Math.random().toString(36).slice(2)}.tar`)
  writeFileSync(path, Buffer.concat(blocks))
  return path
}

/** What a macOS archive holds, as members. */
const macMembers = (): Member[] => [
  { name: `tgmcp-${MAC}/`, kind: 'dir' },
  { name: `tgmcp-${MAC}/tgmcp` },
  { name: `tgmcp-${MAC}/${APP}/`, kind: 'dir' },
  { name: `tgmcp-${MAC}/${APP}/Contents/`, kind: 'dir' },
  { name: `tgmcp-${MAC}/${APP}/Contents/Info.plist` },
]

const nothingWritten = () => expect(readdirSync(work)).toEqual([])

describe('stageArchive', () => {
  test('accepts a well-formed archive', () => {
    for (const triple of onWindows ? [WIN] : [MAC, LINUX, WIN]) {
      const out = join(work, triple)
      mkdirSync(out)
      const s = stageArchive(releaseArchive(triple), triple, out)
      expect(s.dir.startsWith(out)).toBe(true)
      expect(statSync(s.tgmcp).isFile()).toBe(true)
      expect(s.tgmcp).toBe(join(s.dir, triple === WIN ? 'tgmcp.exe' : 'tgmcp'))
      expect(readFileSync(join(s.dir, 'README.md'), 'utf8')).toBe('README.md')
      if (triple === MAC) {
        expect(s.app).toBe(join(s.dir, APP))
        expect(readFileSync(join(s.app!, 'Contents', 'Info.plist'), 'utf8')).toBe('plist')
        expect(lstatSync(join(s.app!, 'Contents', 'Current')).isSymbolicLink()).toBe(true)
      } else if (triple === WIN) {
        expect(s.app).toBe(join(s.dir, TRAY_EXE))
        expect(readFileSync(s.app!, 'utf8')).toBe('tray')
      } else {
        expect(s.app).toBeNull()
      }
    }
  })

  test('extracts into a fresh folder each time', () => {
    const archive = releaseArchive(onWindows ? WIN : LINUX)
    const triple = onWindows ? WIN : LINUX
    const a = stageArchive(archive, triple, work)
    const b = stageArchive(archive, triple, work)
    expect(a.dir).not.toBe(b.dir)
  })

  test.each([
    ['a .. segment', '../evil', /unsafe path/],
    ['a .. segment inside the folder', `tgmcp-${LINUX}/../../evil`, /unsafe path/],
    ['an absolute path', join(tmpdir(), 'tgmcp-stage-abs').replaceAll('\\', '/'), /unsafe path/],
    ['a Windows drive path', 'C:/tgmcp-stage-abs', /unsafe path/],
    ['a backslash', `tgmcp-${LINUX}\\tgmcp`, /unsafe path/],
    ['a . segment', `tgmcp-${LINUX}/./tgmcp`, /unsafe path/],
    ['an empty segment', `tgmcp-${LINUX}//tgmcp`, /unsafe path/],
    ['two slashes ending a folder', `tgmcp-${LINUX}/bin//`, /unsafe path/],
  ])('refuses an archive with %s, and writes nothing', (_what, name, why) => {
    const archive = craft([{ name: `tgmcp-${LINUX}/tgmcp` }, { name }])
    expect(() => stageArchive(archive, LINUX, work)).toThrow(why)
    nothingWritten()
    expect(existsSync(join(work, 'evil'))).toBe(false)
    expect(existsSync(join(dirname(work), 'evil'))).toBe(false)
    expect(existsSync(name)).toBe(false)
  })

  test.skipIf(onWindows)('refuses a link that leaves the app, and cleans up (symlinks need admin on Windows)', () => {
    for (const link of ['/etc', '../../../..', '../../../../..', 'Info.plist/../../../..']) {
      const archive = craft([...macMembers(), { name: `tgmcp-${MAC}/${APP}/Contents/x`, kind: 'symlink', link }])
      expect(() => stageArchive(archive, MAC, work)).toThrow(/link that leads out of the app.*Contents\/x/)
      nothingWritten()
    }
  })

  test.skipIf(onWindows)('refuses a link that points nowhere (symlinks need admin on Windows)', () => {
    const archive = craft([...macMembers(), { name: `tgmcp-${MAC}/${APP}/Contents/x`, kind: 'symlink', link: 'Missing' }])
    expect(() => stageArchive(archive, MAC, work)).toThrow(/link that leads out of the app/)
    nothingWritten()
  })

  test.skipIf(onWindows)('keeps a link that stays inside the app (symlinks need admin on Windows)', () => {
    const archive = craft([...macMembers(), { name: `tgmcp-${MAC}/${APP}/Contents/x`, kind: 'symlink', link: 'Info.plist' }])
    const s = stageArchive(archive, MAC, work)
    expect(lstatSync(join(s.app!, 'Contents', 'x')).isSymbolicLink()).toBe(true)
  })

  test('refuses a member written through a link, before extracting anything', () => {
    const archive = craft([
      ...macMembers(),
      { name: `tgmcp-${MAC}/${APP}/Contents/esc`, kind: 'symlink', link: '/etc' },
      { name: `tgmcp-${MAC}/${APP}/Contents/esc/passwd` },
    ])
    expect(() => stageArchive(archive, MAC, work)).toThrow(/through a link/)
    nothingWritten()
  })

  // Another spelling of the same place must not get past the comparison with the link's name.
  // (A tar that tidies the name before listing it hits the link check instead.)
  test.each([
    ['a . segment', `tgmcp-${MAC}/${APP}/./Contents/esc/x`],
    ['an empty segment', `tgmcp-${MAC}/${APP}/Contents//esc/x`],
    ['a . segment ahead of the link', `tgmcp-${MAC}/./${APP}/Contents/esc/x`],
  ])('a member under a link by way of %s is refused before extracting anything', (_what, name) => {
    const archive = craft([...macMembers(), { name: `tgmcp-${MAC}/${APP}/Contents/esc`, kind: 'symlink', link: '/etc' }, { name }])
    expect(() => stageArchive(archive, MAC, work)).toThrow(/unsafe path|through a link/)
    nothingWritten()
  })

  test('a link written over by a different case is still caught', () => {
    const archive = craft([
      ...macMembers(),
      { name: `tgmcp-${MAC}/${APP}/Contents/Esc`, kind: 'symlink', link: '/etc' },
      { name: `tgmcp-${MAC}/${APP}/Contents/esc/passwd` },
    ])
    expect(() => stageArchive(archive, MAC, work)).toThrow(/through a link/)
    nothingWritten()
  })

  test.each([
    ['a stray file', `tgmcp-${LINUX}/extra.sh`, undefined],
    ['a file in a folder', `tgmcp-${LINUX}/bin/tgmcp`, undefined],
    ['another top folder', 'other/tgmcp', undefined],
    ['the folder of another platform', `tgmcp-${MAC}/tgmcp`, undefined],
    ['the tray app, which Linux has none of', `tgmcp-${LINUX}/${TRAY_EXE}`, undefined],
    ['a hard link', `tgmcp-${LINUX}/README.md`, 'hardlink' as const],
    ['a link as tgmcp itself', `tgmcp-${LINUX}/tgmcp`, 'symlink' as const],
  ])('refuses an archive with an unexpected member: %s', (_what, name, kind) => {
    const members: Member[] = [{ name: `tgmcp-${LINUX}/tgmcp` }, { name, kind, link: kind ? `tgmcp-${LINUX}/tgmcp` : undefined }]
    expect(() => stageArchive(craft(members), LINUX, work)).toThrow(/unexpected member/)
    nothingWritten()
  })

  test('refuses an archive without tgmcp', () => {
    const archive = craft([{ name: `tgmcp-${LINUX}/`, kind: 'dir' }, { name: `tgmcp-${LINUX}/README.md` }])
    expect(() => stageArchive(archive, LINUX, work)).toThrow(/no tgmcp/)
    nothingWritten()
  })

  test('refuses a macOS archive without the app', () => {
    const archive = craft([{ name: `tgmcp-${MAC}/tgmcp` }])
    expect(() => stageArchive(archive, MAC, work)).toThrow(new RegExp(`no ${APP}`))
    nothingWritten()
  })

  test('refuses a triple the release has no build for', () => {
    expect(() => stageArchive(craft([{ name: 'tgmcp-riscv64-unknown-linux-gnu/tgmcp' }]), 'riscv64-unknown-linux-gnu', work)).toThrow(/no release build/)
    nothingWritten()
  })

  test('refuses a file that is not an archive', () => {
    const junk = join(base, 'junk.tar.xz')
    writeFileSync(junk, 'not an archive at all')
    expect(() => stageArchive(junk, LINUX, work)).toThrow(/Couldn't read the archive/)
    nothingWritten()
  })
})

describe('verifyChecksum', () => {
  const archive = () => {
    const path = join(base, 'tgmcp-x86_64-unknown-linux-gnu.tar.xz')
    writeFileSync(path, 'some archive bytes')
    return path
  }
  const digest = createHash('sha256').update('some archive bytes').digest('hex')

  test('accepts the right digest, in the .sha256 file layout', () => {
    expect(() => verifyChecksum(archive(), `${digest}  tgmcp-x86_64-unknown-linux-gnu.tar.xz\n`)).not.toThrow()
    expect(() => verifyChecksum(archive(), digest.toUpperCase())).not.toThrow()
  })

  test('checksum mismatch names both hashes', () => {
    const wrong = 'a'.repeat(64)
    expect(() => verifyChecksum(archive(), `${wrong}  x\n`)).toThrow(
      `Checksum mismatch for tgmcp-x86_64-unknown-linux-gnu.tar.xz (expected ${wrong}, got ${digest}).`,
    )
  })

  test('refuses a checksum file with no digest in it', () => {
    expect(() => verifyChecksum(archive(), '<html>Not found</html>')).toThrow(/SHA-256/)
    expect(() => verifyChecksum(archive(), '')).toThrow(/SHA-256/)
  })
})

describe('checkStagedVersions', () => {
  const staged = (app: string | null): Staged => ({ dir: '/s', tgmcp: '/s/tgmcp', app })
  const reader = (tgmcp: string, app: string | null = null): VersionReader & { asked: string[] } => {
    const asked: string[] = []
    return {
      asked,
      tgmcp: path => (asked.push(path), tgmcp),
      app: path => (asked.push(path), app),
    }
  }

  test('accepts a release build of the version, with a matching app', () => {
    expect(() => checkStagedVersions(staged(null), '1.4.0', reader('tgmcp 1.4.0 (release build, linux-x64)'))).not.toThrow()
    expect(() => checkStagedVersions(staged('/s/app'), '1.4.0', reader('tgmcp 1.4.0 (release build, darwin-arm64)\n', '1.4.0'))).not.toThrow()
  })

  test('checkStagedVersions refuses a source-build version line', () => {
    expect(() => checkStagedVersions(staged(null), '1.4.0', reader('tgmcp 1.4.0 (from source, bun 1.4.4)'))).toThrow(/from source/)
  })

  test.each(['tgmcp 1.3.0 (release build, linux-x64)', 'tgmcp 1.4.01 (release build, linux-x64)', 'tgmcp 1.4.0-rc.1 (release build, linux-x64)', 'hello', ''])(
    'refuses a tgmcp that says %j',
    said => {
      expect(() => checkStagedVersions(staged(null), '1.4.0', reader(said))).toThrow(/downloaded tgmcp/)
    },
  )

  test('refuses an app of another version, or one with none', () => {
    const line = 'tgmcp 1.4.0 (release build, darwin-arm64)'
    expect(() => checkStagedVersions(staged('/s/app'), '1.4.0', reader(line, '1.3.0'))).toThrow(/app is version 1\.3\.0, not 1\.4\.0/)
    expect(() => checkStagedVersions(staged('/s/app'), '1.4.0', reader(line, null))).toThrow(/app is version unknown/)
  })

  test('reads only what was staged', () => {
    const r = reader('tgmcp 1.4.0 (release build, linux-x64)', '1.4.0')
    checkStagedVersions(staged(null), '1.4.0', r)
    expect(r.asked).toEqual(['/s/tgmcp'])
  })
})
