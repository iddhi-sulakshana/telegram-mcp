# tgmcp self-update Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `tgmcp` finds new GitHub releases, and on one yes (from the menu bar/tray app or `tgmcp update`) installs `tgmcp` and the app together, restarts both, and checks both came back on the new version.

**Architecture:** All update logic lives in a new `src/update/` module in `tgmcp`. The daemon runs the background check and serves its result to the apps on `/ui/state`; an install started from the app makes the daemon spawn a detached `tgmcp update --yes --from-daemon`, which downloads, verifies, stages, swaps (both or neither), asks the daemon to stop with exit code 75 so its supervisor restarts it on the new file, restarts the app, and waits for both versions on `/status`. On Windows the tray starts the daemon whenever none answers `/health`.

**Tech Stack:** Bun + TypeScript (daemon, CLI, `bun test`), Swift/SwiftUI (macOS menu bar app, one file), C#/WPF .NET 10 (Windows tray: `tray/Core` logic + xunit tests, `tray/App` UI).

**Spec:** `docs/superpowers/specs/2026-12-01-self-update-design.md`

## Global Constraints

- Tests and builds that run code go to `hetzner-iddhi`, never the laptop: `rsync -az --exclude .git --exclude node_modules ./ hetzner-iddhi:/root/work/telegram-mcp/` then `ssh hetzner-iddhi 'cd /root/work/telegram-mcp && bun install --frozen-lockfile && bun test <files>'`. Tray core tests: `ssh hetzner-iddhi 'cd /root/work/telegram-mcp && dotnet run --project tray/Tests'`. The Swift app and `tray/App` (WPF) only build in CI (`menubar` job on macos-15; Windows test job / release `tray` job).
- Repository is the constant `iddhi-sulakshana/telegram-mcp`, derived at build time from `package.json` `repository.url` via `repoSlug`. No environment variable, flag or config key may change it or the API base in a release build.
- API: `GET https://api.github.com/repos/<repo>/releases/latest`, unauthenticated, `User-Agent: tgmcp/<VERSION>`, nothing else about the user.
- HTTPS only; redirects followed only to `github.com`, `api.github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`. Size caps: API JSON 1 MiB, `.sha256` 4 KiB, archive 300 MiB.
- Versions: only `v<MAJOR>.<MINOR>.<PATCH>` tags count; strictly newer than `VERSION` only; anything with a suffix is never offered.
- Background check: 3 minutes after daemon start, then every 12 hours ± up to 30 minutes jitter; only when `isCompiled()` and `config.updates.check !== false`.
- One notification per version, across app and daemon restarts.
- Daemon "stop for update" exit code: `75`.
- New routes take only `ui-token` (403 for `token`); `/status` stays `token`-only. No MCP tool mentions or triggers updates.
- `tgmcp update` without a TTY refuses unless `--yes`. In a source build, `tgmcp update` and `--check` print that this tgmcp runs from a checkout (update with `git pull`) and exit 1.
- Backups: macOS/Linux `tgmcp.previous` and `Telegram MCP.app.previous` beside the originals; Windows `tgmcp.exe.old` and `TelegramMCPTray.exe.old`, deleted at the next start of the new version.
- Wait for both back: up to 120 s on macOS (Keychain prompts), 60 s elsewhere.
- App identification header: `X-Tgmcp-App: <menubar|tray>/<version>` on every app request.
- Commits: no Claude/AI co-author trailer, no "Generated with" line (user's global rule).

## Review Focus

- **An archive whose members escape the staging folder** (`../x`, absolute paths, a symlink in the `.app` pointing outside it): refuse before anything is extracted. → Task 4 test `refuses archives with escaping members`.
- **A swap that fails on the second item** (app folder rename fails after `tgmcp` was swapped): both originals are back, byte for byte. → Task 5 test `a failure on the second item puts the first back`.
- **The daemon not coming back** (terminal-run daemon, no supervisor): the update reports files updated + "start `tgmcp daemon` again", exit code non-zero, progress phase `failed` with that text, and `.previous` files kept. → Task 6 test `reports a daemon that did not come back`.
- **A stale `update.lock`** from a crashed update (pid no longer running): the next update proceeds; a live lock refuses with the running update's progress. → Task 3 test `a lock held by a dead pid is taken over`.
- **The app calling install with a version that isn't the latest known, or an equal/older one** (stale panel, replayed request): refused with 409, nothing spawned. → Task 8 test `install refuses a version that is not the latest known newer release`.

---

### Task 1: Release targets and version/asset parsing

**Files:**
- Create: `src/shared/release-targets.ts` (move `Target`, `TARGETS`, `TRAY_EXE`, `archiveName`, `repoSlug` here from `scripts/release.ts`)
- Modify: `scripts/release.ts` (re-export them from the new module; behaviour unchanged)
- Create: `src/update/release.ts`
- Test: `test/update-release.test.ts`

**Interfaces:**
- Produces:
  - `UPDATE_REPO: string` (= `repoSlug(pkg.repository.url)`)
  - `parseVersion(v: string): [number, number, number] | null` — accepts `1.2.3` or `v1.2.3` only
  - `isNewer(candidate: string, current: string): boolean`
  - `interface ReleaseAsset { name: string; url: string; size: number }`
  - `interface ReleaseInfo { version: string; tag: string; notesUrl: string; publishedAt: string; assets: ReleaseAsset[] }`
  - `parseRelease(json: unknown): ReleaseInfo | null` (from the GitHub API object: `tag_name`, `html_url`, `published_at`, `draft`, `prerelease`, `assets[].name/browser_download_url/size`; null for drafts, prereleases, bad tags)
  - `hostTriple(o?: { platform?: NodeJS.Platform; arch?: string; translated?: () => boolean }): string | null` — same rule as `scripts/install.sh` lines 30–45 (Rosetta → `aarch64-apple-darwin`; `translated` defaults to reading `sysctl -n sysctl.proc_translated`)
  - `pickAssets(rel: ReleaseInfo, triple: string): { archive: ReleaseAsset; checksum: ReleaseAsset } | null`
  - `parseSha256File(text: string): string | null` (first token, 64 lowercase hex after lowercasing; else null)

- [ ] **Step 1: Write the failing tests** in `test/update-release.test.ts`:
  - `parseVersion('v1.3.0')` → `[1,3,0]`; `parseVersion('1.3.0-rc.1')`, `'1.3'`, `'v01.2.3x'` → `null`
  - `isNewer('1.3.1','1.3.0')` true; `isNewer('1.3.0','1.3.0')` false; `isNewer('1.2.9','1.3.0')` false; `isNewer('1.10.0','1.9.9')` true
  - `parseRelease` of a fixture with `prerelease: true` → null; with `tag_name: 'v1.4.0'` → `version: '1.4.0'`, `notesUrl` = `html_url`
  - `hostTriple({ platform: 'darwin', arch: 'x64', translated: () => true })` → `'aarch64-apple-darwin'`; `({ platform: 'win32', arch: 'x64' })` → `'x86_64-pc-windows-msvc'`; `({ platform: 'win32', arch: 'arm64' })` → `null`
  - `pickAssets` returns null when `tgmcp-<triple>.tar.xz.sha256` is missing
  - `parseSha256File('ABC…(64 hex)  tgmcp.tar.xz\n')` → lowercase hex; `parseSha256File('nope')` → null
  - `UPDATE_REPO === 'iddhi-sulakshana/telegram-mcp'`
- [ ] **Step 2: Run** `bun test test/update-release.test.ts test/release.test.ts` on the server. Expected: the new file FAILS (module missing); `release.test.ts` passes.
- [ ] **Step 3: Implement** the move and `src/update/release.ts`.
- [ ] **Step 4: Run** the same command. Expected: both PASS; `bun run typecheck` clean.
- [ ] **Step 5: Commit** `feat(update): release targets, versions and assets`

### Task 2: GitHub fetches with a host allow-list and size caps

**Files:**
- Create: `src/update/github.ts`
- Test: `test/update-github.test.ts`

**Interfaces:**
- Consumes: Task 1 `parseRelease`, `ReleaseInfo`, `UPDATE_REPO`
- Produces:
  - `type Fetcher = (url: string, init: RequestInit) => Promise<Response>`
  - `interface GitHubDeps { fetcher: Fetcher; userAgent: string }` and `defaultGitHubDeps(): GitHubDeps` (global `fetch`, `tgmcp/${VERSION}`)
  - `ALLOWED_HOSTS: readonly string[]` (the four hosts in Global Constraints)
  - `getAllowed(url: string, deps: GitHubDeps, maxBytes: number): Promise<Uint8Array>` — `redirect: 'manual'`, follows up to 5 redirects, each `Location` must be `https:` and in `ALLOWED_HOSTS`; throws on a non-2xx, a bigger `content-length` or a body that grows past `maxBytes` (streamed count)
  - `fetchLatest(deps: GitHubDeps): Promise<ReleaseInfo | null>` (1 MiB cap; 404 → null)
  - `downloadTo(url: string, dest: string, maxBytes: number, deps: GitHubDeps): Promise<void>` (streams to `dest`)

- [ ] **Step 1: Write the failing tests** with a fake `Fetcher` (map of URL → `Response`):
  - `refuses a redirect to a host that isn't GitHub's` (302 → `https://evil.example/x` throws, message names the host)
  - `refuses plain http` (`http://api.github.com/...` throws before calling the fetcher)
  - `follows a redirect to release-assets.githubusercontent.com`
  - `stops at the size cap` (body of `maxBytes + 1` bytes without content-length throws)
  - `fetchLatest sends the user agent and nothing else identifying` (assert headers are exactly `user-agent` and `accept: application/vnd.github+json`)
  - `fetchLatest returns null on 404`
- [ ] **Step 2: Run** `bun test test/update-github.test.ts` on the server. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `src/update/github.ts`.
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat(update): fetch from GitHub hosts only, with size caps`

### Task 3: Update state files: progress, lock, check state

**Files:**
- Create: `src/update/state.ts`
- Test: `test/update-state.test.ts`

**Interfaces:**
- Produces (all files in the daemon home, written atomically: temp file + rename, mode 0600):
  - `type UpdatePhase = 'checking' | 'downloading' | 'verifying' | 'installing' | 'restarting' | 'done' | 'failed'`
  - `interface UpdateProgress { from: string; to: string; phase: UpdatePhase; message: string; startedAt: string; finishedAt: string | null; shown: boolean }` in `update.json`
  - `readProgress(home: string): UpdateProgress | null`, `writeProgress(home: string, p: UpdateProgress): void`
  - `acquireLock(home: string, pid?: number, alive?: (pid: number) => boolean): (() => void) | null` — `update.lock` holds the pid; a lock whose pid isn't alive is taken over; returns a release function
  - `interface CheckState { checkedAt: string | null; latest: ReleaseInfo | null; announced: string | null }` in `update-check.json`; `readCheckState(home)`, `writeCheckState(home, s)`; a missing or unparsable file reads as all-null

- [ ] **Step 1: Write the failing tests**: round-trip of progress and check state; `a corrupt update-check.json reads as empty`; `a lock held by a live pid refuses` (`alive: () => true` → null); `a lock held by a dead pid is taken over` (`alive: () => false` → function); release removes `update.lock`.
- [ ] **Step 2: Run** `bun test test/update-state.test.ts` on the server. Expected: FAIL.
- [ ] **Step 3: Implement** `src/update/state.ts` (`alive` defaults to `process.kill(pid, 0)` in a try).
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat(update): progress, lock and check state files`

### Task 4: Stage: verify the checksum, extract only expected members, check versions

**Files:**
- Create: `src/update/stage.ts`
- Test: `test/update-stage.test.ts` (fixtures built in the test with system `tar`; `tar -cJf` on macOS/Linux, `tar -a -cf x.zip` on Windows)

**Interfaces:**
- Consumes: Task 1 `parseSha256File`, `TRAY_EXE`
- Produces:
  - `interface Staged { dir: string; tgmcp: string; app: string | null }` (`app` = staged `Telegram MCP.app` dir on macOS, staged `TelegramMCPTray.exe` on Windows, null on Linux)
  - `verifyChecksum(archive: string, sha256Text: string): void` (throws `Checksum mismatch for <name> (expected …, got …).`)
  - `stageArchive(archive: string, triple: string, workDir: string): Staged` — lists with `tar -tvf` first; allowed members: `tgmcp-<triple>/`, `tgmcp-<triple>/tgmcp` or `tgmcp.exe`, `tgmcp-<triple>/Telegram MCP.app/**`, `tgmcp-<triple>/TelegramMCPTray.exe`; refuses absolute paths, `..` segments, and after extraction any symlink whose resolved target leaves the staged `.app`; then extracts with `tar -xf`
  - `type VersionReader = { tgmcp(path: string): string; app(path: string): string | null }` and `defaultVersionReader` (`<tgmcp> version`; macOS `plutil -extract CFBundleShortVersionString raw <app>/Contents/Info.plist`; Windows `powershell -NoProfile -Command (Get-Item <exe>).VersionInfo.ProductVersion`, trimmed to `x.y.z`)
  - `checkStagedVersions(s: Staged, version: string, read: VersionReader): void` — tgmcp output must start with `tgmcp <version> (release build`; app version must equal `<version>`

- [ ] **Step 1: Write the failing tests**: `accepts a well-formed archive` (stages the expected paths); `refuses archives with escaping members` (`../evil`, `/abs`, a `Telegram MCP.app/Contents/x` symlink → `/etc`); `refuses an archive with an unexpected member`; `checksum mismatch names both hashes`; `checkStagedVersions refuses a source-build version line` (`tgmcp 1.4.0 (from source, bun 1.4.4)`).
- [ ] **Step 2: Run** `bun test test/update-stage.test.ts` on the server. Expected: FAIL.
- [ ] **Step 3: Implement** `src/update/stage.ts`.
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat(update): stage only the expected files, after the checksum`

### Task 5: Swap both or neither

**Files:**
- Create: `src/update/swap.ts`
- Test: `test/update-swap.test.ts`

**Interfaces:**
- Produces:
  - `interface SwapItem { current: string; staged: string; backup: string }`
  - `swapAll(items: SwapItem[], fs?: SwapFs): { undo(): void }` — per item, in order: remove an old `backup` if present, rename `current` → `backup` (skip if `current` doesn't exist), rename `staged` → `current`; on any throw, undo the items done so far in reverse and rethrow. `SwapFs` = `{ rename, rm, exists }` injectable for failure tests.
  - `backupName(path: string, platform?: NodeJS.Platform): string` → `<path>.previous` on darwin/linux, `<path>.old` on win32
  - `cleanOldBackups(paths: string[]): void` — Windows only: delete `*.old` beside each path, ignoring errors (called by the daemon at start, Task 8)

- [ ] **Step 1: Write the failing tests**: `swaps a file and a directory and keeps backups`; `a failure on the second item puts the first back` (fake `rename` throws on the 2nd item's `staged → current`; assert both originals' contents and that no `.previous` remains); `undo after success restores both`.
- [ ] **Step 2: Run** `bun test test/update-swap.test.ts` on the server. Expected: FAIL.
- [ ] **Step 3: Implement** `src/update/swap.ts`.
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat(update): swap tgmcp and the app together or not at all`

### Task 6: The install: preflight, download, stage, swap, restart, wait

**Files:**
- Create: `src/update/platform.ts` (where things are and how to restart them)
- Create: `src/update/install.ts`
- Test: `test/update-install.test.ts` (end to end in a temp install folder + temp home, fake fetcher, a stub daemon `Bun.serve` serving `/status` and `/admin/update/stop`)

**Interfaces:**
- Consumes: Tasks 1–5; `MENUBAR_LABEL`/`menubarPlistPath` from `src/launchd.ts`; `installTray` from `src/tray.ts`; `readToken`/`readUiToken`/`openSecretStore`
- Produces:
  - `interface InstalledApp { kind: 'menubar' | 'tray'; path: string; running: boolean }`
  - `findInstalledApp(execPath: string, platform?: NodeJS.Platform): InstalledApp | null` — macOS: the bundle named by the menubar plist's `ProgramArguments` (…`/Contents/MacOS/TelegramMCPBar` → bundle), `running` = `launchctl print gui/<uid>/com.telegram-mcp.menubar` succeeds; Windows: `TelegramMCPTray.exe` next to `execPath`, `running` = mutex `Local\TelegramMCPTray` exists (spawn `TelegramMCPTray.exe --is-running`, Task 10); Linux: null
  - `restartApp(app: InstalledApp): void` — macOS `launchctl kickstart -k gui/<uid>/com.telegram-mcp.menubar`; Windows `<tray> --quit` then `installTray(getPaths())`
  - `interface InstallDeps { github: GitHubDeps; execPath: string; platform: NodeJS.Platform; home: string; triple: string | null; releaseBuild: boolean; versions: VersionReader; app: InstalledApp | null; daemon: DaemonLink; restartApp(app: InstalledApp): void; now(): number; sleep(ms: number): Promise<void>; waitMs: number }`
  - `interface DaemonLink { status(): Promise<{ version: string; app: { kind: string; version: string; seenAt: string } | null } | null>; stopForUpdate(): Promise<boolean> }` — built from tokens read **before** the swap (`daemonLink(port, token, uiToken)`)
  - `defaultInstallDeps(): Promise<InstallDeps>`
  - `runUpdate(o: { version: string | null; deps: InstallDeps; out(line: string): void; progress?: boolean }): Promise<{ ok: boolean; message: string }>` — steps: lock → preflight (refusals in spec 4.2) → `fetchLatest` → refuse unless newer (and equal to `o.version` when given) → download to `<dirname(execPath)>/.tgmcp-update-<random>/` → verify → stage → check versions → `swapAll` (tgmcp, then app) → `stopForUpdate` → `restartApp` if `app.running` → poll `status()` every 1 s until daemon version = new and (app not running before, or app version = new) or `waitMs` → write `done`/`failed` progress and return. Writes progress at each phase when `progress` is true. Removes the staging folder in `finally`.
  - Messages (exact): done → `Updated to tgmcp <v>.`; daemon missing → `tgmcp <v> is installed, but the daemon didn't come back. Start it again with \`tgmcp daemon\`.`; app missing → `tgmcp <v> is installed and the daemon runs it, but the <menu bar app|tray app> didn't come back. Start it with \`tgmcp menubar\`.` Both failure messages end with `The old version is kept as <backup paths>.`

- [ ] **Step 1: Write the failing tests** (`waitMs: 2000`, `sleep` real but short):
  - `updates tgmcp and the app and waits for both` — stub daemon reports old version until `/admin/update/stop` is called, then the new one; app reported new after `restartApp` called; asserts files swapped, backups present, progress `done`, result `Updated to tgmcp 9.9.9.`
  - `reports a daemon that did not come back` — stub keeps reporting the old version; result `ok: false`, exact message above, progress `failed`, backups kept
  - `refuses a source build` (`releaseBuild: false`), `refuses an unwritable app folder` (chmod 0500 on POSIX; skipped on win32 with reason), `refuses when the release is not newer`, `refuses a version other than the latest`
  - `a second update while one runs is refused with the first's progress`
  - `the checksum mismatch leaves everything untouched`
- [ ] **Step 2: Run** `bun test test/update-install.test.ts` on the server. Expected: FAIL.
- [ ] **Step 3: Implement** `src/update/platform.ts` and `src/update/install.ts`.
- [ ] **Step 4: Run** the same. Expected: PASS. CI runs it on ubuntu-24.04, macos-15 and windows-2025 (existing `test` matrix in `.github/workflows/ci.yml`).
- [ ] **Step 5: Commit** `feat(update): install tgmcp and the app, restart both, wait for both`

### Task 7: The daemon's background check and the `updates.check` setting

**Files:**
- Modify: `src/shared/config.ts` (`updates: z.object({ check: z.boolean().default(true) }).prefault({})` in `ConfigSchema`; add `"updates": { "check": true }` to `DEFAULT_CONFIG_TEXT` and `config.example.json`)
- Create: `src/update/checker.ts`
- Test: `test/update-checker.test.ts`, `test/config.test.ts` (one case)

**Interfaces:**
- Consumes: Tasks 1–3
- Produces:
  - `interface UpdateView { current: string; releaseBuild: boolean; latest: { version: string; notesUrl: string; publishedAt: string } | null; checkedAt: string | null; announce: boolean; progress: UpdateProgress | null }` (`latest` only when newer than `current`; `announce` true when `latest` exists and `announced !== latest.version`)
  - `class UpdateChecker { constructor(o: { home: string; version: string; releaseBuild: boolean; enabled(): boolean; github?: GitHubDeps; log(msg: string): void; firstDelayMs?: number; intervalMs?: number; jitterMs?: number }); start(): void; stop(): void; checkNow(): Promise<UpdateView>; view(): UpdateView; markAnnounced(version: string): void; markProgressShown(): void }`
  - Background check skipped when `!releaseBuild || !enabled()`; `checkNow()` runs regardless of `enabled()` but returns `latest: null` when `!releaseBuild`. Failures: one `daemon.log` line, state unchanged.

- [ ] **Step 1: Write the failing tests** (fake fetcher, `firstDelayMs: 10`, `intervalMs: 50`, `jitterMs: 0`):
  - `checks after the first delay and again on the interval`
  - `does nothing in a source build or with updates.check false`
  - `announce is true once per version, across a new checker on the same home` (`markAnnounced('1.4.0')`, new instance → `announce: false`; a 1.5.0 release → `announce: true`)
  - `a failed check is quiet and keeps the last result`
  - `parseConfig('{}').updates.check === true` and `false` round-trips (config.test.ts)
- [ ] **Step 2: Run** `bun test test/update-checker.test.ts test/config.test.ts` on the server. Expected: FAIL.
- [ ] **Step 3: Implement** `src/update/checker.ts` and the config key.
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat(update): the daemon checks for a new release`

### Task 8: Daemon routes, app versions, stop-for-update

**Files:**
- Modify: `src/shared/protocol.ts` (`UI_APP_HEADER = 'x-tgmcp-app'`)
- Modify: `src/daemon/main.ts` (create/start/stop `UpdateChecker`; `DaemonOptions.update?: { github?: GitHubDeps; releaseBuild?: boolean; spawnUpdate?: (version: string) => void; onStopForUpdate?: () => void }`; `runDaemon`'s `onStopForUpdate` = `shutdown('update')` then `process.exit(75)`; at start on win32 `cleanOldBackups([process.execPath, <tray next to it>])`)
- Modify: `src/daemon/service.ts` (`touchUi(features, app?: { kind: string; version: string })`; `uiState()` and `/status` gain `update: UpdateView` and `app: { kind; version; seenAt } | null`; `startUpdate(version): { ok: true } | { ok: false; status: 409 | 423; message: string }`)
- Modify: `src/daemon/server.ts` (routes below; `isUiRoute` covers them)
- Test: `test/update-daemon.test.ts`; extend `UI_ROUTES` in `test/ui-token.test.ts`

**Interfaces:**
- Consumes: Task 7 `UpdateChecker`, `UpdateView`; Task 3 `readProgress`, `acquireLock`
- Produces (all `ui-token` only):
  - `POST /ui/update/check` → `200 UpdateView` (calls `checkNow`)
  - `POST /ui/update/install` body `{ version }` → `202 { ok: true }` after `spawnUpdate(version)`; `409` when `version` isn't the checker's `latest.version`; `423` with the running progress when `update.lock` is held
  - `POST /ui/update/seen` body `{ version }` → `markAnnounced(version)`; body `{ progress: true }` → `markProgressShown()`
  - `POST /admin/update/stop` → `202`, then after the response is flushed `onStopForUpdate()`
  - Default `spawnUpdate`: `spawn(...selfCommand(), 'update', '--yes', '--from-daemon', '--version', v)` with `detached: true`, `stdio: ['ignore', fd(update.log), fd(update.log)]`, `windowsHide: true`, then `unref()`
  - App header parsing: `menubar/1.3.0` or `tray/1.3.0`; anything else ignored

- [ ] **Step 1: Write the failing tests** (real daemon via `createDaemon`, `FakeTelegram`, `update.github` fake, `releaseBuild: true`, `spawnUpdate` and `onStopForUpdate` recorded):
  - `/ui/state carries the update view and the app version` (request with `x-tgmcp-app: menubar/1.2.9` → `app.version === '1.2.9'`)
  - `install refuses a version that is not the latest known newer release` (409, `spawnUpdate` not called)
  - `install spawns the updater with the version` (202, called with `'9.9.9'`)
  - `install while update.lock is held returns 423 with the progress`
  - `stop-for-update answers 202 and then calls onStopForUpdate`
  - In `ui-token.test.ts`: the four new routes are in `UI_ROUTES` (403 with `token`, 401 without)
  - `no MCP tool output mentions updates` (call `telegram_status` via `DaemonClient`; text has no `update`)
- [ ] **Step 2: Run** `bun test test/update-daemon.test.ts test/ui-token.test.ts` on the server. Expected: FAIL.
- [ ] **Step 3: Implement** the protocol constant, service, server and main changes.
- [ ] **Step 4: Run** the full suite `bun test` and `bun run typecheck` on the server. Expected: all PASS.
- [ ] **Step 5: Commit** `feat(update): daemon routes, app versions and stop-for-update`

### Task 9: `tgmcp update` and `tgmcp status`

**Files:**
- Create: `src/update/cli.ts`
- Modify: `src/cli.ts` (`case 'update'`, `HELP` lines, `status()` lines)
- Test: `test/update-cli.test.ts`

**Interfaces:**
- Consumes: Task 6 `runUpdate`, `defaultInstallDeps`; Task 2 `fetchLatest`
- Produces:
  - `updateCommand(args: string[], io: { isTTY: boolean; ask(q: string): Promise<string>; out(l: string): void; deps?: InstallDeps }): Promise<number>` (exit code)
  - Flags: `--check`, `--yes`, `--version <x.y.z>`, `--from-daemon` (writes progress, no prompt)
  - Prompt text before `y/N`: version, `notesUrl`, then: `Updating restarts the daemon: drafts waiting for approval are dropped (<n> waiting now), and open Claude sessions reconnect by themselves but keep their old tgmcp until they restart.` and on darwin `macOS will ask once whether tgmcp and Telegram MCP may use the "telegram-mcp" Keychain item: choose Always Allow.` (`n` from `/status` sessions' `pending` sum; omitted when the daemon is down)
  - `status()` lines: `update: tgmcp <v> is out: use Update in the <menu bar|tray> app, or run \`tgmcp update\`.` and `app: <kind> <version>`, plus `warning: the <app> is <x>, the daemon is <y>: update them together.` when they differ

- [ ] **Step 1: Write the failing tests**: `refuses without a TTY unless --yes` (exit 1, message names `--yes`); `a source build prints the git pull message and exits 1`; `--check prints the newer version and installs nothing`; `n at the prompt installs nothing`.
- [ ] **Step 2: Run** `bun test test/update-cli.test.ts` on the server. Expected: FAIL.
- [ ] **Step 3: Implement** `src/update/cli.ts` and the `src/cli.ts` wiring.
- [ ] **Step 4: Run** `bun test && bun run typecheck` on the server. Expected: PASS.
- [ ] **Step 5: Commit** `feat(update): tgmcp update, and the update line in tgmcp status`

### Task 10: Windows tray: keep the daemon running, show and start updates

**Files:**
- Create: `tray/Core/DaemonKeeper.cs` (pure decision logic)
- Create: `tray/Core/Updates.cs` (`UiUpdate` model, which notification/banner to show)
- Modify: `tray/Core/Models.cs` (`UiState` gains `UiUpdate? Update` and `UiAppSeen? App`)
- Modify: `tray/Core/DaemonApi.cs` (`X-Tgmcp-App: tray/<ProductVersion>` header; `HealthAsync()`; `CheckUpdateAsync()`; `InstallUpdateAsync(string version)`; `MarkUpdateSeenAsync(string version)`; `MarkUpdateResultShownAsync()`)
- Modify: `tray/Core/Settings.cs` (`KeepDaemon` = not `--no-keep-daemon` and `TELEGRAM_MCP_KEEP_DAEMON` ≠ `off`; carried in `LaunchArgs()`)
- Create: `tray/App/DaemonProcess.cs` (start `tgmcp.exe daemon` from `Path.GetDirectoryName(Environment.ProcessPath)`, `CreateNoWindow`, env `TELEGRAM_MCP_HOME`/`TELEGRAM_MCP_PORT`/`TELEGRAM_MCP_SECRET_STORE` from `Settings`, stderr appended to `<home>\daemon.stderr.log`; a missing `tgmcp.exe` → keeper off, panel says `tgmcp.exe isn't next to this app.`)
- Modify: `tray/App/TrayController.cs`, `tray/App/PanelViewModel.cs`, `tray/App/PanelWindow.xaml`, `tray/App/Toasts.cs` (banner, confirmation, version + Check for updates, one toast per version, one "Updated to tgmcp X.Y.Z." toast)
- Modify: `tray/App/App.xaml.cs` (`--is-running` exits 0 when the mutex exists, else 1; `TryOwn` retried for up to 5 s at start)
- Test: `tray/Tests/DaemonKeeperTests.cs`, `tray/Tests/UpdatesTests.cs`, `tray/Tests/DaemonApiTests.cs` (header + new calls), `tray/Tests/SettingsTests.cs`

**Interfaces:**
- Consumes: Task 8 routes and JSON (`update`, `app`)
- Produces:
  - `public enum KeeperAction { None, Start, GiveUp }`
  - `public sealed class DaemonKeeper(TimeProvider time) { public KeeperAction Observe(bool healthy); public string? Problem { get; } }` — `Start` after 2 unhealthy observations in a row; after a start, no new start for 15 s; a daemon that dies within 60 s of a start counts as a quick failure; back-off between starts 0 s, 10 s, 30 s, 60 s; after 3 quick failures → `GiveUp` with `Problem = "The daemon keeps stopping: see daemon.log"`; 5 minutes healthy resets the counters
  - `public static class UpdateNotices { public static string? BannerText(UiUpdate u); public static bool ShouldToast(UiUpdate u); public static string? ResultText(UiUpdate u); }`
  - Confirmation copy: same three warnings as Task 9 (no Keychain line on Windows), plus the release-notes link and **Update** / **Not now**

- [ ] **Step 1: Write the failing tests**: `starts after two failed polls, not one`; `backs off and gives up after three quick failures`; `a healthy daemon resets the counters`; `a daemon already answering is never started`; `ShouldToast only when announce is true`; `DaemonApi sends X-Tgmcp-App on every request`; `InstallUpdateAsync posts the version`; `Settings --no-keep-daemon turns it off and LaunchArgs keeps it`.
- [ ] **Step 2: Run** `dotnet run --project tray/Tests` on the server. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** Core, then the App wiring (`TrayController` polls `HealthAsync` on its timer and acts on `KeeperAction`).
- [ ] **Step 4: Run** `dotnet run --project tray/Tests` on the server. Expected: PASS. The WPF app compiles in CI's Windows job; push the branch and check it's green.
- [ ] **Step 5: Commit** `feat(tray): keep the daemon running, and show and start updates`

### Task 11: macOS menu bar: show and start updates

**Files:**
- Modify: `menubar/TelegramMCPBar.swift`

**Interfaces:**
- Consumes: Task 8 routes and JSON
- Produces (in the Swift file):
  - `struct UiUpdate: Decodable { let current: String; let releaseBuild: Bool; let latest: UiRelease?; let checkedAt: String?; let announce: Bool; let progress: UiUpdateProgress? }`, `struct UiRelease: Decodable { let version: String; let notesUrl: String; let publishedAt: String }`, `struct UiUpdateProgress: Decodable { let from, to, phase, message: String; let shown: Bool }`, `struct UiAppSeen: Decodable { let kind, version, seenAt: String }`; `UiState` gains `let update: UiUpdate?` and `let app: UiAppSeen?`
  - Every request in `Store` sets `X-Tgmcp-App: menubar/<CFBundleShortVersionString>`
  - `Store.checkForUpdates()`, `Store.installUpdate(version:)`, `Store.markUpdateSeen(version:)`, `Store.markUpdateResultShown()`
  - UI: a `Banner` at the top of Home `tgmcp X.Y.Z is out · Update…` (and the progress message while one runs); a confirmation sheet with the release-notes link, the three warnings including the Keychain line, **Update** / **Not now**; the version and a **Check for updates** button next to the footer's Quit; one `UNUserNotification` per version (identifier `update-<version>`, clicking opens the panel on the confirmation); one "Updated to tgmcp X.Y.Z." notification from `progress.phase == "done" && !shown`; a mismatch banner when `app.version` ≠ `update.current`

- [ ] **Step 1: Implement** the models and `Store` calls; build with `./menubar/build.sh` in CI (`menubar` job) by pushing the branch. Expected: the job is green.
- [ ] **Step 2: Implement** the banner, sheet, footer and notifications; push. Expected: `menubar` job green.
- [ ] **Step 3: Commit** `feat(menubar): show and start updates`

### Task 12: Docs and changelog

**Files:**
- Modify: `README.md` (new "Updating" section after the install section; replace "Upgrading a release: run the installer again…" with a pointer to it; Windows: "the tray starts the daemon" replaces "keep `tgmcp daemon` running in a terminal" in the install notes and the tray section, and the panel note about no Restart button stays; mention `--no-keep-daemon`)
- Modify: `CHANGELOG.md` (two lines under Unreleased: the updater; the tray keeping the daemon running)
- Modify: `skill/telegram-mcp/reference/setup.md` (same Windows change)
- Modify: `docs/superpowers/specs/2026-12-01-self-update-design.md` (section 5: the off switch is `--no-keep-daemon` / `TELEGRAM_MCP_KEEP_DAEMON=off`, not a settings UI)

- [ ] **Step 1: Write** the README "Updating" section covering: what is checked and how often; `updates.check: false`; trusts the GitHub release, checks sha256, always asks, newer only, no prereleases; drafts dropped and Claude sessions keep their old proxy; macOS Keychain Always Allow; going back by hand with `tgmcp.previous` / `Telegram MCP.app.previous` / `.old` files; source checkouts update with `git pull`.
- [ ] **Step 2: Run** `bun test test/release.test.ts` on the server (it checks CHANGELOG sections). Expected: PASS.
- [ ] **Step 3: Commit** `docs: updating tgmcp, and the tray keeping the daemon running`
