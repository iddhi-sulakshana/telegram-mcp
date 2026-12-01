// The platforms a release is built for, and how its files are named. Shared by the release
// script (which builds them) and the updater (which looks for them), so the two can't drift.

export interface Target {
  /** Rust-style triple, as kv names its archives. */
  triple: string
  /** bun build --target */
  bun: string
  label: string
  os: 'darwin' | 'linux' | 'windows'
}

export const TARGETS: Target[] = [
  { triple: 'aarch64-apple-darwin', bun: 'bun-darwin-arm64', label: 'Apple Silicon macOS', os: 'darwin' },
  { triple: 'x86_64-apple-darwin', bun: 'bun-darwin-x64', label: 'Intel macOS', os: 'darwin' },
  { triple: 'x86_64-pc-windows-msvc', bun: 'bun-windows-x64', label: 'x64 Windows', os: 'windows' },
  { triple: 'aarch64-unknown-linux-gnu', bun: 'bun-linux-arm64', label: 'ARM64 Linux', os: 'linux' },
  { triple: 'x86_64-unknown-linux-gnu', bun: 'bun-linux-x64', label: 'x64 Linux', os: 'linux' },
]

export const TRAY_EXE = 'TelegramMCPTray.exe'

export const archiveName = (t: Target) => `tgmcp-${t.triple}.${t.os === 'windows' ? 'zip' : 'tar.xz'}`

/** "owner/name" from package.json's repository url. */
export function repoSlug(url: string): string {
  const m = /github\.com[/:]([^/]+\/[^/.]+?)(?:\.git)?\/?$/.exec(url)
  if (!m) throw new Error(`Can't read a GitHub owner/name from "${url}".`)
  return m[1]!
}
