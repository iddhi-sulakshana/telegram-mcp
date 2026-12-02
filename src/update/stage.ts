import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, lstatSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import { TARGETS, TRAY_EXE, type Target } from '../shared/release-targets'
import { parseSha256File } from './release'

// The security boundary for what a release archive may put on disk: the checksum first, then
// only the members we expect, extracted into a folder of their own, then the version checks.

/** What was extracted. `dir` is `tgmcp-<triple>/`, which holds both paths. */
export interface Staged {
  dir: string
  tgmcp: string
  /** The `Telegram MCP.app` folder (macOS), `TelegramMCPTray.exe` (Windows), null on Linux. */
  app: string | null
}

const APP_NAME = 'Telegram MCP.app'
// scripts/release.ts packs these beside tgmcp. They are extracted but never installed.
const DOCS = ['README.md', 'LICENSE', 'CHANGELOG.md']
const TAR_TIMEOUT_MS = 5 * 60_000

// The tools that read the archive and the staged files are the system's own, not whatever comes
// first on the PATH. (Linux has no one place for tar. On Windows, Git's tar reads neither zip nor
// "C:\..." paths.)
const system32 = (...parts: string[]) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...parts)
const TAR = process.platform === 'darwin' ? '/usr/bin/tar' : process.platform === 'win32' ? system32('tar.exe') : 'tar'
const PLUTIL = '/usr/bin/plutil'
const POWERSHELL = system32('WindowsPowerShell', 'v1.0', 'powershell.exe')

function sha256(path: string): string {
  const hash = createHash('sha256')
  const buf = Buffer.alloc(1 << 20)
  const fd = openSync(path, 'r')
  try {
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) hash.update(buf.subarray(0, n))
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

/** Throws unless `archive` hashes to the digest in `sha256Text` (a `.sha256` file's content). */
export function verifyChecksum(archive: string, sha256Text: string): void {
  const name = basename(archive)
  const expected = parseSha256File(sha256Text)
  if (!expected) throw new Error(`The checksum file for ${name} doesn't hold a SHA-256 digest.`)
  const got = sha256(archive)
  if (got !== expected) throw new Error(`Checksum mismatch for ${name} (expected ${expected}, got ${got}).`)
}

function tar(args: string[]): string {
  const r = spawnSync(TAR, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: TAR_TIMEOUT_MS })
  if (r.error || r.status !== 0) {
    const why = r.error?.message ?? r.stderr.trim().split('\n')[0]
    throw new Error(`Couldn't read the archive with tar${why ? `: ${why}` : '.'}`)
  }
  return r.stdout
}

interface Member {
  /** As tar lists it, so a folder ends in "/". */
  name: string
  /** The first character of tar's long listing: `-` file, `d` folder, `l` symlink, `h` hard link, and so on. */
  type: string
}

/** Every member of the archive, listed without extracting anything. */
function listArchive(archive: string): Member[] {
  const lines = (out: string) => {
    const l = out.split(/\r?\n/)
    if (l.at(-1) === '') l.pop()
    return l
  }
  // Names come from the plain listing, where each is exactly one line; the long one adds the type.
  const names = lines(tar(['-tf', archive]))
  const long = lines(tar(['-tvf', archive]))
  const members = names.map((name, i) => ({ name, type: long[i]?.[0] ?? '' }))
  // A name with a newline in it would shift one listing against the other.
  if (names.length !== long.length || members.some((m, i) => !long[i]!.includes(m.name))) throw new Error("Couldn't make sense of the archive's file list.")
  return members
}

/**
 * An absolute path, a drive, a backslash, a control character, or any ".." / "." / empty segment:
 * all of those can name one place two ways, which the link checks below compare by segment.
 * One trailing "/" is fine, it is how a folder is listed.
 */
const unsafePath = (name: string) =>
  /^([/\\]|[A-Za-z]:)/.test(name) ||
  /[\\\x00-\x1f\x7f]/.test(name) ||
  (name.endsWith('/') ? name.slice(0, -1) : name).split('/').some(seg => seg === '' || seg === '.' || seg === '..')

/** Compares paths the way a case-insensitive disk would, so "Esc" can't hide a link that "esc" writes through. */
const fold = (p: string) => p.normalize('NFC').toLowerCase()

/** Throws unless every member is one we expect, and the ones we need are all there. Writes nothing. */
function checkMembers(members: Member[], root: string, os: Target['os']): void {
  const exe = `${root}/${os === 'windows' ? 'tgmcp.exe' : 'tgmcp'}`
  const appDir = `${root}/${APP_NAME}`
  const tray = os === 'windows' ? `${root}/${TRAY_EXE}` : null
  const files = new Set([exe, ...DOCS.map(d => `${root}/${d}`), ...(tray ? [tray] : [])])
  const isFile = (t: string) => t === '-'
  const isDir = (t: string) => t === 'd'
  const seen = new Set<string>()
  const links = new Set<string>()
  for (const { name, type } of members) {
    if (unsafePath(name)) throw new Error(`The archive has an unsafe path: "${name}".`)
    const path = name.endsWith('/') ? name.slice(0, -1) : name
    const inApp = os === 'darwin' && path.startsWith(`${appDir}/`)
    const ok =
      path === root ? isDir(type)
      : files.has(path) ? isFile(type)
      : path === appDir && os === 'darwin' ? isDir(type)
      // Inside the app, plain files, folders and symlinks. Where a symlink points is checked once it is extracted.
      : inApp ? isFile(type) || isDir(type) || type === 'l'
      : false
    if (!ok) throw new Error(`The archive has an unexpected member: "${name}".`)
    seen.add(path)
    if (type === 'l') links.add(fold(path))
  }
  // A member below a symlink would be written wherever the link points.
  for (const { name } of members) {
    const parts = name.split('/')
    for (let i = 1; i < parts.length; i++) {
      if (links.has(fold(parts.slice(0, i).join('/')))) throw new Error(`The archive writes through a link: "${name}".`)
    }
  }
  if (!seen.has(exe)) throw new Error(`The archive has no ${basename(exe)}.`)
  if (os === 'darwin' && ![...seen].some(p => p === appDir || p.startsWith(`${appDir}/`))) throw new Error(`The archive has no ${APP_NAME}.`)
  if (tray && !seen.has(tray)) throw new Error(`The archive has no ${TRAY_EXE}.`)
}

/** Throws if any symlink in the extracted app resolves to somewhere outside it, or nowhere. */
function checkLinks(app: string, shown: string): void {
  const inside = realpathSync(app)
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry)
      const st = lstatSync(path)
      if (st.isDirectory()) {
        walk(path)
      } else if (st.isSymbolicLink()) {
        let real: string | null = null
        try {
          real = realpathSync(path)
        } catch {
          // Dangling, or a loop: nothing to show it stays inside.
        }
        if (real === null || (real !== inside && !real.startsWith(inside + sep))) {
          throw new Error(`The archive has a link that leads out of the app: "${relative(shown, path).replaceAll('\\', '/')}".`)
        }
      }
    }
  }
  walk(app)
}

/**
 * Extracts the archive's `tgmcp-<triple>/` into a new folder under `workDir` and returns where
 * things landed. The listing is checked before tar writes anything; the folder is removed if
 * anything fails afterwards.
 */
export function stageArchive(archive: string, triple: string, workDir: string): Staged {
  const target = TARGETS.find(t => t.triple === triple)
  if (!target) throw new Error(`There is no release build for ${triple}.`)
  const root = `tgmcp-${triple}`
  // One resolved path for both tar calls. (GNU tar reads a relative "host:file" as a remote archive.)
  const file = resolve(archive)
  checkMembers(listArchive(file), root, target.os)

  const into = mkdtempSync(join(workDir, 'stage-'))
  try {
    tar(['--no-same-owner', '--no-same-permissions', '-xf', file, '-C', into])
    const dir = join(into, root)
    const app = target.os === 'darwin' ? join(dir, APP_NAME) : target.os === 'windows' ? join(dir, TRAY_EXE) : null
    if (target.os === 'darwin') checkLinks(app!, dir)
    return { dir, tgmcp: join(dir, target.os === 'windows' ? 'tgmcp.exe' : 'tgmcp'), app }
  } catch (e) {
    rmSync(into, { recursive: true, force: true })
    throw e
  }
}

/** How the versions of staged files are read. Injected in tests: the default runs the files. */
export type VersionReader = {
  /** What `<tgmcp> version` prints. */
  tgmcp(path: string): string
  /** The app's version, null when this platform has no app to read. */
  app(path: string): string | null
}

function run(cmd: string, args: string[], what: string, env?: Record<string, string>): string {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'], env: env && { ...process.env, ...env } })
  if (r.error || r.status !== 0) {
    const why = r.error?.message ?? r.stderr.trim().split('\n')[0]
    throw new Error(`Couldn't read the version of ${what}${why ? `: ${why}` : '.'}`)
  }
  return r.stdout.trim()
}

export const defaultVersionReader: VersionReader = {
  tgmcp: path => run(path, ['version'], 'the downloaded tgmcp'),
  app(path) {
    if (process.platform === 'darwin') {
      return run(PLUTIL, ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', join(path, 'Contents', 'Info.plist')], 'the downloaded menu bar app')
    }
    if (process.platform === 'win32') {
      // The path goes in an environment variable so no quoting rule can change what the command does.
      const out = run(POWERSHELL, ['-NoProfile', '-Command', '(Get-Item -LiteralPath $env:TGMCP_STAGED).VersionInfo.ProductVersion'], 'the downloaded tray app', { TGMCP_STAGED: path })
      return /^\d+\.\d+\.\d+/.exec(out)?.[0] ?? out
    }
    return null
  },
}

/** Throws unless the staged tgmcp is a release build of `version` and the staged app (if any) is `version` too. */
export function checkStagedVersions(s: Staged, version: string, read: VersionReader): void {
  const said = read.tgmcp(s.tgmcp).trim().split(/\r?\n/)[0] ?? ''
  if (!said.startsWith(`tgmcp ${version} (release build`)) {
    throw new Error(`The downloaded tgmcp says "${said}", not a release build of ${version}.`)
  }
  if (s.app === null) return
  const app = read.app(s.app)
  if (app !== version) throw new Error(`The downloaded app is version ${app ?? 'unknown'}, not ${version}.`)
}
