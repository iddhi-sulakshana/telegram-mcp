import { describe, expect, test } from 'bun:test'
import { UPDATE_REPO, hostTriple, isNewer, parseRelease, parseSha256File, parseVersion, pickAssets } from '../src/update/release'

const asset = (name: string, size = 10) => ({ name, browser_download_url: `https://github.com/x/y/releases/download/v1.4.0/${name}`, size })

const fixture = (over: Record<string, unknown> = {}) => ({
  tag_name: 'v1.4.0',
  html_url: 'https://github.com/iddhi-sulakshana/telegram-mcp/releases/tag/v1.4.0',
  published_at: '2026-12-01T10:00:00Z',
  draft: false,
  prerelease: false,
  assets: [
    asset('tgmcp-aarch64-apple-darwin.tar.xz', 1234),
    asset('tgmcp-aarch64-apple-darwin.tar.xz.sha256', 100),
    asset('tgmcp-x86_64-pc-windows-msvc.zip', 5678),
    asset('tgmcp-x86_64-pc-windows-msvc.zip.sha256', 100),
    asset('tgmcp-installer.sh', 50),
  ],
  ...over,
})

describe('versions', () => {
  test('parseVersion takes 1.2.3 or v1.2.3 and nothing else', () => {
    expect(parseVersion('v1.3.0')).toEqual([1, 3, 0])
    expect(parseVersion('1.3.0')).toEqual([1, 3, 0])
    expect(parseVersion('1.3.0-rc.1')).toBeNull()
    expect(parseVersion('1.3')).toBeNull()
    expect(parseVersion('v01.2.3x')).toBeNull()
    expect(parseVersion('')).toBeNull()
  })

  test('isNewer is strictly newer, compared number by number', () => {
    expect(isNewer('1.3.1', '1.3.0')).toBe(true)
    expect(isNewer('1.3.0', '1.3.0')).toBe(false)
    expect(isNewer('1.2.9', '1.3.0')).toBe(false)
    expect(isNewer('1.10.0', '1.9.9')).toBe(true)
    expect(isNewer('2.0.0', '1.99.99')).toBe(true)
  })

  test('isNewer is false when either side is not a plain version', () => {
    expect(isNewer('1.4.0-rc.1', '1.3.0')).toBe(false)
    expect(isNewer('1.4.0', 'dev')).toBe(false)
  })
})

describe('parseRelease', () => {
  test('reads the version, tag, notes link, date and assets', () => {
    const rel = parseRelease(fixture())
    expect(rel).not.toBeNull()
    expect(rel!.version).toBe('1.4.0')
    expect(rel!.tag).toBe('v1.4.0')
    expect(rel!.notesUrl).toBe('https://github.com/iddhi-sulakshana/telegram-mcp/releases/tag/v1.4.0')
    expect(rel!.publishedAt).toBe('2026-12-01T10:00:00Z')
    expect(rel!.assets).toContainEqual({
      name: 'tgmcp-aarch64-apple-darwin.tar.xz',
      url: 'https://github.com/x/y/releases/download/v1.4.0/tgmcp-aarch64-apple-darwin.tar.xz',
      size: 1234,
    })
  })

  test('drafts, prereleases and tags with a suffix are never offered', () => {
    expect(parseRelease(fixture({ prerelease: true }))).toBeNull()
    expect(parseRelease(fixture({ draft: true }))).toBeNull()
    expect(parseRelease(fixture({ tag_name: 'v1.4.0-rc.1' }))).toBeNull()
    expect(parseRelease(fixture({ tag_name: 'nightly' }))).toBeNull()
  })

  test('only v-prefixed tags count', () => {
    expect(parseRelease(fixture({ tag_name: '1.4.0' }))).toBeNull()
  })

  test('anything that is not a release object is null', () => {
    expect(parseRelease(null)).toBeNull()
    expect(parseRelease('v1.4.0')).toBeNull()
    expect(parseRelease([])).toBeNull()
    expect(parseRelease({})).toBeNull()
    expect(parseRelease(fixture({ html_url: 5 }))).toBeNull()
  })

  test('skips assets that are malformed', () => {
    const rel = parseRelease(fixture({ assets: [asset('ok.zip'), { name: 'no-url.zip', size: 1 }, 'x', null, { ...asset('bad-size.zip'), size: -1 }] }))
    expect(rel!.assets.map(a => a.name)).toEqual(['ok.zip'])
  })
})

describe('hostTriple', () => {
  test('maps platform and arch to a release triple', () => {
    expect(hostTriple({ platform: 'darwin', arch: 'arm64' })).toBe('aarch64-apple-darwin')
    expect(hostTriple({ platform: 'darwin', arch: 'x64', translated: () => false })).toBe('x86_64-apple-darwin')
    expect(hostTriple({ platform: 'linux', arch: 'x64' })).toBe('x86_64-unknown-linux-gnu')
    expect(hostTriple({ platform: 'linux', arch: 'arm64' })).toBe('aarch64-unknown-linux-gnu')
    expect(hostTriple({ platform: 'win32', arch: 'x64' })).toBe('x86_64-pc-windows-msvc')
  })

  test('an Intel binary under Rosetta takes the native Apple Silicon build', () => {
    expect(hostTriple({ platform: 'darwin', arch: 'x64', translated: () => true })).toBe('aarch64-apple-darwin')
  })

  test('there is no build for Windows on ARM or other platforms', () => {
    expect(hostTriple({ platform: 'win32', arch: 'arm64' })).toBeNull()
    expect(hostTriple({ platform: 'freebsd', arch: 'x64' })).toBeNull()
    expect(hostTriple({ platform: 'linux', arch: 'ia32' })).toBeNull()
  })
})

describe('pickAssets', () => {
  const rel = parseRelease(fixture())!

  test('finds the archive and its checksum for the triple', () => {
    const got = pickAssets(rel, 'aarch64-apple-darwin')
    expect(got?.archive.name).toBe('tgmcp-aarch64-apple-darwin.tar.xz')
    expect(got?.checksum.name).toBe('tgmcp-aarch64-apple-darwin.tar.xz.sha256')
    expect(pickAssets(rel, 'x86_64-pc-windows-msvc')?.archive.name).toBe('tgmcp-x86_64-pc-windows-msvc.zip')
  })

  test('null when the checksum is missing', () => {
    const noSum = { ...rel, assets: rel.assets.filter(a => a.name !== 'tgmcp-aarch64-apple-darwin.tar.xz.sha256') }
    expect(pickAssets(noSum, 'aarch64-apple-darwin')).toBeNull()
  })

  test('null when the archive is missing, or the triple is unknown', () => {
    const noArchive = { ...rel, assets: rel.assets.filter(a => a.name !== 'tgmcp-aarch64-apple-darwin.tar.xz') }
    expect(pickAssets(noArchive, 'aarch64-apple-darwin')).toBeNull()
    expect(pickAssets(rel, 'riscv64-unknown-linux-gnu')).toBeNull()
  })
})

describe('parseSha256File', () => {
  const hex = 'ABCDEF0123456789'.repeat(4)

  test('takes the first token, lowercased', () => {
    expect(parseSha256File(`${hex}  tgmcp.tar.xz\n`)).toBe(hex.toLowerCase())
    expect(parseSha256File(`${hex.toLowerCase()}\n`)).toBe(hex.toLowerCase())
  })

  test('anything but 64 hex digits is null', () => {
    expect(parseSha256File('nope')).toBeNull()
    expect(parseSha256File('')).toBeNull()
    expect(parseSha256File(`${hex}00  tgmcp.tar.xz`)).toBeNull()
    expect(parseSha256File(`${'g'.repeat(64)}  x`)).toBeNull()
  })
})

describe('UPDATE_REPO', () => {
  test('is the repository in package.json', () => {
    expect(UPDATE_REPO).toBe('iddhi-sulakshana/telegram-mcp')
  })
})
