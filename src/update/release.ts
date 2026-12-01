import { spawnSync } from 'node:child_process'
import pkg from '../../package.json'
import { TARGETS, archiveName, repoSlug } from '../shared/release-targets'

/** Where releases come from: package.json's repository, fixed at build time. Nothing can change it. */
export const UPDATE_REPO: string = repoSlug(pkg.repository.url)

/** "1.2.3" or "v1.2.3" as [major, minor, patch]; anything else (a suffix, a missing part, a leading zero) is null. */
export function parseVersion(v: string): [number, number, number] | null {
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(v)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** True when `candidate` is strictly newer than `current`. False if either isn't a plain version. */
export function isNewer(candidate: string, current: string): boolean {
  const a = parseVersion(candidate)
  const b = parseVersion(current)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]!
  }
  return false
}

export interface ReleaseAsset {
  name: string
  url: string
  size: number
}

export interface ReleaseInfo {
  /** "1.4.0", without the "v". */
  version: string
  /** The git tag, "v1.4.0". */
  tag: string
  /** The release page, with its notes. */
  notesUrl: string
  publishedAt: string
  assets: ReleaseAsset[]
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function parseAsset(a: unknown): ReleaseAsset | null {
  if (!isObject(a)) return null
  const { name, browser_download_url: url, size } = a
  if (typeof name !== 'string' || typeof url !== 'string' || typeof size !== 'number') return null
  if (!Number.isFinite(size) || size < 0) return null
  return { name, url, size }
}

/**
 * A release from GitHub's `releases/latest` JSON. Null when it isn't a release we'd install: a
 * draft, a prerelease, or a tag that isn't plain `v<major>.<minor>.<patch>`.
 */
export function parseRelease(json: unknown): ReleaseInfo | null {
  if (!isObject(json)) return null
  const { tag_name: tag, html_url: notesUrl, published_at: publishedAt, draft, prerelease, assets } = json
  if (draft === true || prerelease === true) return null
  if (typeof tag !== 'string' || typeof notesUrl !== 'string' || typeof publishedAt !== 'string') return null
  // parseVersion also takes "1.4.0", but only `v`-prefixed tags are releases of ours.
  const v = tag.startsWith('v') ? parseVersion(tag) : null
  if (!v) return null
  return {
    version: v.join('.'),
    tag,
    notesUrl,
    publishedAt,
    assets: Array.isArray(assets) ? assets.flatMap(a => parseAsset(a) ?? []) : [],
  }
}

/** An Intel build running under Rosetta on Apple Silicon (what scripts/install.sh checks). */
function rosettaTranslated(): boolean {
  const r = spawnSync('sysctl', ['-n', 'sysctl.proc_translated'], { encoding: 'utf8' })
  return r.status === 0 && r.stdout.trim() === '1'
}

const OS: Partial<Record<string, string>> = { darwin: 'apple-darwin', linux: 'unknown-linux-gnu', win32: 'pc-windows-msvc' }
const CPU: Partial<Record<string, string>> = { arm64: 'aarch64', x64: 'x86_64' }

/**
 * The release triple this machine runs, or null when releases have no build for it. Same rule as
 * scripts/install.sh: under Rosetta the native Apple Silicon build is the right one.
 */
export function hostTriple(o: { platform?: NodeJS.Platform; arch?: string; translated?: () => boolean } = {}): string | null {
  const platform = o.platform ?? process.platform
  const arch = o.arch ?? process.arch
  const nativeArch = platform === 'darwin' && arch === 'x64' && (o.translated ?? rosettaTranslated)() ? 'arm64' : arch
  const os = OS[platform]
  const cpu = CPU[nativeArch]
  if (!os || !cpu) return null
  const triple = `${cpu}-${os}`
  return TARGETS.some(t => t.triple === triple) ? triple : null
}

/** The archive for `triple` and its `.sha256`. Null if the release lacks either: we don't install without a checksum. */
export function pickAssets(rel: ReleaseInfo, triple: string): { archive: ReleaseAsset; checksum: ReleaseAsset } | null {
  const target = TARGETS.find(t => t.triple === triple)
  if (!target) return null
  const archive = rel.assets.find(a => a.name === archiveName(target))
  const checksum = rel.assets.find(a => a.name === `${archiveName(target)}.sha256`)
  return archive && checksum ? { archive, checksum } : null
}

/** The digest in a `.sha256` file ("<hex>  <name>"): lowercase, 64 hex digits, or null. */
export function parseSha256File(text: string): string | null {
  const first = text.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  return /^[0-9a-f]{64}$/.test(first) ? first : null
}
