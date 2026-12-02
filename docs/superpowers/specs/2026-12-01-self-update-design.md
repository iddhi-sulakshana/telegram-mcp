# tgmcp self-update: check for a new release, ask, install the daemon and the app together

Date: 2026-12-01. Status: approved by Iddhi to build.

Prior art: kv's self-update, `key-vault-for-llm/docs/superpowers/specs/2026-11-16-kv-self-update-design.md`
and `key-vault-for-llm/docs/updating.md`. This design follows it wherever telegram-mcp allows, and says
where it can't.

## Why

Updating a release today is a manual job:
- run the install one-liner again;
- run `tgmcp install && tgmcp menubar` to restart the daemon and the app on the new version;
- on macOS, answer the Keychain prompts, because every new build is a new program to macOS.

Nobody finds out a new version exists unless they look. And since #47 (the `ui-token` split), a
half-done update breaks things: an old menu bar or tray app gets 403 from a new daemon, so approvals stop
reaching the user. The daemon and the app have to update and restart together.

Everyone on 1.2.0 has to install 1.3.0 by hand whatever happens. Putting the updater into 1.3.0 makes
1.3.0 the last version anyone installs by hand.

## What's decided

- **Follow kv's self-update** as closely as telegram-mcp allows. (Iddhi)
- **1.3.0 waits for the updater** and ships it together with the fixes already on `main` (#35–#47).
  (Iddhi)
- From kv, which Iddhi chose to follow:
  - **The app tells and asks.** Nothing installs until the user says yes.
  - **All three platforms**: macOS, Windows and Linux. Linux has no app, so there it's the CLI.
  - **No signing key.** tgmcp trusts the latest GitHub release of `iddhi-sulakshana/telegram-mcp` and
    checks each download against the checksum published with it. The trade-off: whoever can publish a
    release on the repo (Iddhi, anyone with write access, or someone who takes over one of those GitHub
    accounts) can put a build in front of every user. The user still has to say yes to it.
  - **How the user is told**: a line in the app, plus one notification per new version.
  - **A new release is offered right away**, at each install's next check, as kv does. There's no
    waiting period and no promote step. A bad release is stopped by publishing a fixed one, or by
    deleting it or marking it a prerelease, which takes it out of `/releases/latest` at the next
    check. (Iddhi)
- **`tgmcp` holds the one code path.** The daemon checks, the apps show the result and ask, and the
  install runs in `tgmcp`. (Assistant's proposal; Iddhi approved.)
- **On Windows the tray app keeps the daemon running**: it starts `tgmcp daemon` in the background
  whenever none is running, so the daemon comes back after an update. (Assistant's proposal; Iddhi
  approved.)
- **`tgmcp update` from a terminal works while the app runs.** `kv update` refuses then, because kv's
  CLI can't restart kv's tray; `tgmcp` already knows how to restart both apps. (Assistant's proposal;
  Iddhi approved.)
- **Builds from source never update themselves.** (Assistant's proposal; Iddhi approved.)

## Goals

1. tgmcp finds out on its own when a newer release is out, on every platform.
2. One yes installs the update completely: download, verify, swap `tgmcp` and the app, restart the
   daemon and the app, and check that both came back on the new version. No manual steps.
3. The daemon and the app are never left on different versions by an update. If they still end up
   different (an app quit by hand, an old copy started from somewhere else), the user is told.
4. tgmcp installs only the latest published GitHub release, only when it's newer than the one running,
   and only after the download matches its published checksum.
5. Afterwards the user knows what to expect: the Keychain prompts on macOS, open Claude sessions keeping
   their old proxy until they restart, and what happened to drafts that were waiting.

## Non-goals

- Installing without asking, or on a schedule.
- Downgrades, picking a version, or prereleases. Only the latest release is offered.
- Updating a checkout (`git pull`) or any install that isn't a release build.
- Signing (Apple Developer ID, Authenticode).
- A Linux app, or a `tgmcp install` for systemd.
- Running the Windows daemon as a service or a scheduled task.
- Automatic rollback (kv's call too; see 4.8).
- Making proxies and daemons of different versions work together. That's a rule for future releases
  (see Constraints), not part of this work.
- Restarting the `tgmcp mcp` proxies of open Claude sessions.

## Anti-goals (a failure even if it "works")

- **An update path easier to abuse than publishing a GitHub release.** The release is the trust root.
  Nothing may widen it: no update URL in an environment variable, flag or `config.json`; HTTPS only;
  no hosts other than GitHub's.
- **A Claude session able to start an update** through an MCP tool or the bridge `token`. Only the
  apps' `ui-token` routes and a person at a terminal can.
- **A half-replaced install.** If anything fails before the swap is complete, the old files stay
  exactly as they were.
- **The daemon and the app left on different versions** by an update.
- **Telegram silently offline.** If the daemon doesn't come back after an update, the user is told
  plainly, in the app (if it's up) and in the CLI.
- **Nagging.** One notification per version, never repeated for that version.
- **Leaking anything about the user to GitHub** beyond what a request to a public URL must carry.

## How things work today (constraints)

- **Release assets** (`scripts/release.ts`): one archive per target, `tgmcp-<triple>.tar.xz`, or
  `tgmcp-x86_64-pc-windows-msvc.zip`, each with a `.sha256` beside it. Targets: Apple Silicon and Intel
  macOS, x64 and ARM64 Linux, x64 Windows. The macOS archives contain `tgmcp` and `Telegram MCP.app`
  (universal). The Windows zip contains `tgmcp.exe` and `TelegramMCPTray.exe`. A tag with a suffix is a
  prerelease. Nothing in the release workflow needs to change for the updater.
- **Where things are installed:**
  - macOS and Linux: `tgmcp` in `~/.local/bin` (`TGMCP_INSTALL_DIR`); on macOS the app in
    `~/Applications`.
  - Windows: `tgmcp.exe` and `TelegramMCPTray.exe` in `%LOCALAPPDATA%\Programs\tgmcp`.
- **Who keeps what running:**
  - macOS: the daemon is a launchd agent with `KeepAlive` true (`src/launchd.ts`), so it comes back
    whenever it exits. The menu bar app is a launchd agent with `KeepAlive` on unsuccessful exit; its
    plist names the app's executable.
  - Windows: the tray starts at login from a `HKCU\...\Run` value it writes itself. It is one per user
    (a named mutex); `--quit` asks the running copy to quit and waits up to 5 s (`tray/App/Instance.cs`).
    Nothing runs the daemon: the README says to keep `tgmcp daemon` open in a terminal.
  - Linux: nothing, unless the user set up their own systemd user service.
- **The installers** already check the sha256 and swap by rename, so a running process keeps its old
  file. On Windows the running exe is renamed to `.old` first. The PowerShell installer already quits
  the tray and starts the new one.
- **Release build or not**: `isCompiled()` in `src/shared/runtime.ts`. A source run is never a release
  build.
- **Daemon start-up**: it binds its port first, so a second daemon fails before touching Telegram. On
  SIGTERM/SIGINT it stops cleanly (`stop()` flushes `desks.json` and the session store).
- **Drafts waiting for approval live only in memory** (`src/daemon/approvals.ts`). A daemon restart
  drops them.
- **Routes and tokens** (#47): `/ui/*` and `/admin/*` take only `ui-token`; `/bridge`, `/events` and
  `/status` take only `token`. The proxies and `tgmcp call` never read `ui-token`, and a test checks
  that. `/health` is open and says only `{ ok, service }`.
- **The apps** poll `GET /ui/state` and send `X-Tgmcp-Features`. The menu bar app's version is its
  `CFBundleShortVersionString` (set by `menubar/build.sh`); the tray's is its assembly version
  (`-p:Version`).
- **macOS Keychain**: every new build is a new program to macOS, so the daemon and the menu bar app each
  ask once more for the "telegram-mcp" Keychain item (README, "Upgrading"). The user has to choose
  Always Allow. Until they do, the new daemon waits at start-up.
- **Open Claude sessions** run `tgmcp mcp` from the installed path. After a rename swap they keep running
  the old file and reconnect to the new daemon. So each release's daemon has to accept the previous
  release's proxies, or say in its release notes that sessions need restarting (as #39 did).

## Design

### 1. Release side: nothing new

The updater uses the assets the release workflow already publishes. Every release from 1.3.0 on can
be updated to any later one. The repository is a constant compiled into `tgmcp` from `package.json`'s
`repository.url`, as `scripts/release.ts` reads it; the updater never reads `GITHUB_REPOSITORY` or any
other environment variable for it.

### 2. Checking (the daemon)

The daemon is the one process that runs on all three platforms, so it does the background check.

- **Request**: `GET https://api.github.com/repos/iddhi-sulakshana/telegram-mcp/releases/latest`,
  which leaves out drafts and prereleases. Unauthenticated, `User-Agent: tgmcp/<version>`, nothing else
  about the user.
- **Newer?** The tag must be `v<semver>` and strictly greater than the running version. A release
  without this platform's archive or its `.sha256` counts as "no update yet".
- **When**: 3 minutes after the daemon starts, then every 12 hours (with some jitter), only in a
  release build. The last check and the last version announced are kept in a small state file in the
  daemon's home folder, so a restart doesn't re-check at once or re-announce.
- **Opt-out**: `updates.check: false` in `config.json` turns off every automatic check. The daemon reads
  `config.json` already and isn't started from a shell, so a config key reaches it where an environment
  variable wouldn't (kv needed `--login on` and `setx` for the same reason). Only the user edits it; no
  tool changes it. An explicit check from the app or `tgmcp update --check` still works. (Assistant's
  call; kv uses `KV_UPDATE_CHECK=off`.)
- **Failures are quiet**: offline, rate-limited or GitHub down says nothing and tries again at the next
  interval. A line goes to `daemon.log`.
- **What the daemon serves**: the running version, the latest known release (version, release-notes
  URL), when it last checked, and the state of any update in progress or just finished (section 4). It
  goes in `/ui/state` for the apps and in `/status` for `tgmcp status`. Not in any MCP tool's output:
  the model has nothing to do with updates.
- **Check now**: a `ui-token` route the app's **Check for updates** button calls.

### 3. Telling the user

- **The app** (menu bar on macOS, tray on Windows):
  - When a newer release is known, the panel shows a line: "tgmcp X.Y.Z is out · Update…".
  - One notification per new version, never repeated for that version, across restarts of the app or
    the daemon. On macOS, clicking it opens the confirmation. On Windows, if the tray's toasts can open
    the panel the way approval toasts do, it opens the confirmation; otherwise it only informs and the
    panel line is the way in. (Builder's call.)
  - Somewhere in the panel: the running version and a **Check for updates** button.
- **The confirmation** (in the app):
  - the version, and a link to its release notes on GitHub;
  - that updating restarts the daemon, and what that costs right now: the number of drafts waiting for
    approval (they are dropped, and their Claude calls get an error), and that Claude sessions reconnect
    by themselves but keep their old `tgmcp mcp` until they restart;
  - on macOS, that the Keychain will ask once for tgmcp and once for Telegram MCP: choose Always Allow;
  - **Update** and **Not now**.
- **`tgmcp status`**: one line when an update is known: "tgmcp X.Y.Z is out: use Update in the menu bar
  app, or run `tgmcp update`." It also shows the version the app last reported (section 6).
- **CLI**:
  - `tgmcp update --check` checks GitHub now and prints the result; it installs nothing. It works with
    or without a daemon.
  - `tgmcp update` checks, shows the version and the same warnings as the confirmation, asks `y/N`,
    then installs. When stdin isn't a terminal it needs `--yes`, so a script or an agent can't start
    one by accident.
  - In a build from source, both say this tgmcp runs from a checkout and is updated with `git pull`,
    and exit 1.

### 4. Installing (one code path, in `tgmcp`)

#### 4.1 Who runs it

- **From the app**: the app calls a `ui-token` route with the version it showed. The daemon refuses
  unless that's the latest release it knows and it's newer, then starts `tgmcp update` itself as a
  detached process (its own process group, or on Windows a hidden detached process), with `--yes` and
  the version. That process must survive the daemon exiting, on all three platforms. It writes its
  progress to a state file in the home folder; the daemon serves it in `/ui/state`, so the app can
  show "Downloading…", "Installing…", "Restarting…" or the error.
- **From a terminal**: `tgmcp update` runs the same steps in the foreground and prints the same
  progress.
- **One at a time**: a lock in the home folder. A second update while one runs is refused with the
  first one's progress.

#### 4.2 Before touching anything

Refuse, with what to do instead, if:
- this isn't a release build;
- the installed `tgmcp` (canonical `process.execPath`) is in a folder the user can't write;
- the app is installed (the launchd plist on macOS, or `TelegramMCPTray.exe` next to `tgmcp.exe` on
  Windows) but its folder isn't writable. The daemon and the app update together or not at all;
- the release has no archive for this platform. On macOS, pick the archive the way the installer does
  (native Apple Silicon even under Rosetta).

Read every secret the update needs (`token` for `/status`, `ui-token` for the shutdown route) now,
before the swap. After the swap the running `tgmcp` is a renamed file, and macOS may not hand Keychain
items to it.

#### 4.3 Download

Download the archive and its `.sha256` by the asset URLs the GitHub API returned for that release, into
a new temporary folder next to the installed `tgmcp` (same filesystem, so the swap is a rename).
HTTPS only. Redirects are followed only to GitHub's own hosts (`github.com`,
`objects.githubusercontent.com`, `release-assets.githubusercontent.com`). Every download has a size
cap.

#### 4.4 Verify, and stop at the first failure

- the release's version is newer than the running one;
- the archive's sha256 matches its published `.sha256`. This catches a damaged or cut-off download. It
  doesn't prove who made the release (section 7).

#### 4.5 Stage

- Extract only the expected members: `tgmcp-<triple>/tgmcp` (or `tgmcp.exe`), and
  `tgmcp-<triple>/Telegram MCP.app/…` or `tgmcp-<triple>/TelegramMCPTray.exe`. Refuse an archive with
  absolute paths, `..`, or links that point outside where they're extracted.
- Run the new `tgmcp version` and check it says `tgmcp X.Y.Z (release build`.
- Check the new app's version: `CFBundleShortVersionString` on macOS, the file version on Windows.

#### 4.6 Swap: both or neither

- **macOS and Linux**:
  - keep the current `tgmcp` as `tgmcp.previous` beside it (one backup, for going back by hand);
  - rename the new file over `tgmcp`. The rename gives it a new inode, so running proxies and the
    running daemon keep their old code. Never write into the existing file.
  - On macOS, the same for the app: rename `Telegram MCP.app` to a `.previous` name beside it, then the
    new bundle into place.
- **Windows**: rename the running `tgmcp.exe` and `TelegramMCPTray.exe` to `.old` (Windows allows
  renaming a running exe), then move the new ones into place. Keep the `.old` files until the new
  version has started once, then delete them at the next start (kv's call).
- If any step fails, put back everything already moved, and report the error. Never leave one of the
  two replaced and the other not.

#### 4.7 Restart

1. **The daemon.** Ask it to stop over a new `ui-token` route on `/admin`. It stops cleanly (as on
   SIGTERM) and exits with a code that means "restart me" (75). Then:
   - macOS: launchd's `KeepAlive` starts it again on the new file;
   - Windows: the tray starts it (section 5);
   - Linux: a systemd user service with `Restart=on-failure` or `always` starts it again;
   - a daemon the user ran by hand in a terminal stays stopped (see 4.8).
   If no daemon is running at the start, there's nothing to stop.
2. **The app.**
   - macOS: if its launchd agent is loaded, `launchctl kickstart -k` it.
   - Windows: ask the running tray to quit (`--quit`), then start the new one with the same arguments
     its `Run` value has. The new tray retries taking the single-instance mutex for a few seconds while
     the old one lets go.
   - If the app wasn't running, leave it so.

#### 4.8 Check that both came back

- Wait until `/status` reports the new version, and, if the app was running, until the daemon has seen
  the app report the new version (section 6). On macOS allow time for the Keychain prompts: wait up to
  about 2 minutes, and say in the progress that macOS may be asking.
- **Both back**: done (4.9).
- **The daemon didn't come back** (a terminal daemon, or no service): say so plainly: the files are
  updated, and `tgmcp daemon` has to be started again. On Windows this only happens if the tray isn't
  running.
- **The app didn't come back**: say so, and that `tgmcp menubar` starts it. Don't roll back; the new
  files stay (kv's call). The message names the `.previous` / `.old` files for going back by hand.

#### 4.9 Afterwards

- The new app shows once: "Updated to tgmcp X.Y.Z." The daemon reads the finished update's state file
  at start and serves the result once.
- `tgmcp update` prints the same, plus that open Claude sessions keep their old proxy until they
  restart or `/mcp` reconnects.
- On Windows, if the user had the daemon in a terminal, the message says the tray now runs it in the
  background and the old terminal can be closed.

### 5. Windows: the tray keeps the daemon running

- When the tray can't reach the daemon (`/health`) for two polls in a row, it starts
  `tgmcp.exe daemon` from the folder it's installed in, hidden, with the home, port and secret store it
  was started with (as environment variables), and its stderr going to `daemon.stderr.log` in the home
  folder, as on macOS.
- It backs off: if the daemon it started exits again soon, it waits longer before the next try, and
  after a few quick failures it stops and shows "The daemon keeps stopping: see daemon.log".
- A daemon the user runs in a terminal is fine: the tray sees it on `/health` and starts nothing. Only
  one daemon can own the port anyway.
- `--no-keep-daemon` (or `TELEGRAM_MCP_KEEP_DAEMON=off`) turns it off; on by default. No settings switch in the panel. (Assistant's call.)
- The README section that says to keep `tgmcp daemon` open in a terminal on Windows changes to say the
  tray does it.
- In a checkout (no `tgmcp.exe` next to the tray), the tray starts nothing unless told where `tgmcp`
  is. (Builder's call how.)

### 6. The daemon knows which version the app is

- The apps send their version with every daemon request, the way they send `X-Tgmcp-Features`.
- The daemon keeps the last version each app reported and when, and serves it in `/status`. That's how
  4.8 knows the new app came back.
- When the app's version and the daemon's differ, the app shows "The menu bar app is X, the daemon is
  Y: update them together", and `tgmcp status` warns the same. This covers mismatches the updater
  didn't cause too, like an old app started by hand. (Assistant's call.)

### 7. Security notes

- **Trust root**: the GitHub release on `iddhi-sulakshana/telegram-mcp`. The checksum only guards
  against a damaged download, not a bad release. What protects against a bad release is that nothing
  installs without the user saying yes.
- **Repo hygiene that helps now**: 2FA or a passkey on every account with write access, and a ruleset
  so only Iddhi can push `v*` tags (the tag is what publishes a release).
- **No override**: no environment variable, flag or config key in a release build changes where tgmcp
  looks for updates. Tests pass the fetcher and base URL in through the update module's own parameters;
  a release build has no way to set them.
- **Downgrades**: only a strictly newer version installs, so an old release can't be pushed back as an
  update.
- **Who can start it**: the app (with `ui-token`) or a person at a terminal. No MCP tool, and nothing
  on the bridge `token`. A Claude session with shell access could still run `tgmcp update --yes`, as it
  could run the installer; `--yes` only exists to stop it happening by accident (same as kv).
- **Later**: a signature check (and Developer ID signing, which would also end the Keychain prompts)
  fits in at 4.4 without changing the rest.

### 8. Docs and release

- README: an "Updating" section (what is checked and how often, the opt-out, that tgmcp trusts the
  GitHub release and always asks, what happens to drafts and Claude sessions, the Keychain prompts, how
  to go back by hand), and the Windows daemon change.
- CHANGELOG: the updater and the Windows daemon change under Unreleased.
- The 1.3.0 release notes still say to install 1.3.0 by hand and update the daemon and app together
  (#47), since 1.2.0 has no updater.

## Approaches considered

- **`tgmcp` holds the one code path; the daemon checks; the apps show and ask.** Chosen. It's kv's
  "one code path, used by the tray and the CLI", moved to the one program present on all three
  platforms. The apps only gain UI.
- **Each app checks and installs by itself, like kv's tray.** Rejected: kv's tray is the same binary as
  its CLI, but here it would mean the same security-sensitive code written twice (Swift and C#), plus a
  third copy for the CLI, and nothing for Linux.
- **Tell only, and point to the install one-liner.** Rejected: it leaves the restart of the daemon and
  the app to the user, which is the step that goes wrong since #47.
- **For the Windows daemon: stop it and tell the user to start it again.** Rejected (Iddhi chose the
  tray keeping it running): Telegram would stay offline until someone noticed.

## Testing expectations

Tests run on `hetzner-iddhi`, not the laptop.

- Unit tests:
  - version comparison, including prerelease-looking tags and equal versions;
  - picking the platform's archive from a release's asset list, including a missing `.sha256`;
  - checksum verification: good, mismatched, missing or malformed `.sha256`;
  - refusing an older or equal version, a source build, an unwritable folder;
  - extraction: only the expected members, refusing `..`, absolute paths and outside links;
  - redirects to a host that isn't GitHub's are refused;
  - one notification per version across restarts.
- Swap tests in a temp folder on all three CI platforms, including the failure path: a failure in the
  middle leaves both the old `tgmcp` and the old app in place.
- Daemon tests (real daemon, `FakeTelegram`): the new routes take only `ui-token` and refuse `token`;
  the install route refuses a version that isn't the latest known; the stop route flushes and exits
  with 75; the app version is recorded and a mismatch shows.
- The tray's daemon keeping: starts one when `/health` fails, not when a daemon answers, backs off.
- An end-to-end test against a local fake release, through the injected fetcher: check, download,
  verify, stage, swap, stop the daemon, and see a new daemon report the new version.
- That end-to-end test runs in CI on the macOS, Windows and Linux runners, in a temp install folder
  and home, so the platform-specific swap and restart are exercised before 1.3.0 is tagged. No manual
  dry run and no scratch repo. (Assistant's call; Iddhi asked to skip the dry run.)
- The app side (menu bar and tray UI, the Keychain prompts) is first tried for real when the release
  after 1.3.0 ships. What makes this acceptable: the app only shows and asks; the install and restart
  run in `tgmcp`, which the CI test covers.

## Left to the builder

- Exact UI text and where the update line, version and Check for updates sit in each app.
- The check jitter, the state files' format and names, and the lock.
- Exact timeouts and back-off numbers, within what's written above.
- How to extract (system `tar`, which the installers already use, or a library) as long as 4.5's rules
  hold.
- Route names and payload shapes.
- How the tray hides the daemon's console window, and how a checkout's tray finds `tgmcp`.
- Whether a Windows toast can open the confirmation.
