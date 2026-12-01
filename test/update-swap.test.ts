import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backupName, cleanOldBackups, swapAll, type SwapFs, type SwapItem } from '../src/update/swap'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tgmcp-update-swap-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const p = (...parts: string[]) => join(root, ...parts)
const read = (path: string) => readFileSync(path, 'utf8')

/** The installed tgmcp (a file) and Telegram MCP.app (a folder), plus a staged update for each. */
function layout(): { tgmcp: SwapItem; app: SwapItem } {
  mkdirSync(p('install', 'Telegram MCP.app', 'Contents'), { recursive: true })
  writeFileSync(p('install', 'tgmcp'), 'old tgmcp')
  writeFileSync(p('install', 'Telegram MCP.app', 'Contents', 'version'), 'old app')
  mkdirSync(p('work', 'Telegram MCP.app', 'Contents'), { recursive: true })
  writeFileSync(p('work', 'tgmcp'), 'new tgmcp')
  writeFileSync(p('work', 'Telegram MCP.app', 'Contents', 'version'), 'new app')
  return {
    tgmcp: { current: p('install', 'tgmcp'), staged: p('work', 'tgmcp'), backup: p('install', 'tgmcp.previous') },
    app: { current: p('install', 'Telegram MCP.app'), staged: p('work', 'Telegram MCP.app'), backup: p('install', 'Telegram MCP.app.previous') },
  }
}

const appVersion = (item: SwapItem) => read(join(item.current, 'Contents', 'version'))

/** The real file system, with a hook that can make one call throw. */
function failing(on: { rename?: (from: string, to: string) => boolean; rm?: (path: string) => boolean }): SwapFs {
  return {
    rename: (from, to) => {
      if (on.rename?.(from, to)) throw new Error(`rename ${from} failed`)
      renameSync(from, to)
    },
    rm: path => {
      if (on.rm?.(path)) throw new Error(`rm ${path} failed`)
      rmSync(path, { recursive: true, force: true })
    },
    exists: path => existsSync(path),
  }
}

describe('swapAll', () => {
  test('swaps a file and a directory and keeps backups', () => {
    const { tgmcp, app } = layout()
    swapAll([tgmcp, app])
    expect(read(tgmcp.current)).toBe('new tgmcp')
    expect(appVersion(app)).toBe('new app')
    expect(read(tgmcp.backup)).toBe('old tgmcp')
    expect(read(join(app.backup, 'Contents', 'version'))).toBe('old app')
    expect(existsSync(tgmcp.staged)).toBe(false)
    expect(existsSync(app.staged)).toBe(false)
  })

  test('moves files by rename only, so a running process keeps its old file', () => {
    const { tgmcp } = layout()
    const before = statSync(tgmcp.current).ino
    swapAll([tgmcp])
    if (process.platform === 'win32') return // no stable inode numbers there
    expect(statSync(tgmcp.backup).ino).toBe(before)
    expect(statSync(tgmcp.current).ino).not.toBe(before)
  })

  test('replaces an older backup, so only one is kept', () => {
    const { tgmcp, app } = layout()
    writeFileSync(tgmcp.backup, 'ancient tgmcp')
    mkdirSync(join(app.backup, 'Contents'), { recursive: true })
    writeFileSync(join(app.backup, 'Contents', 'stale'), 'ancient app')
    swapAll([tgmcp, app])
    expect(read(tgmcp.backup)).toBe('old tgmcp')
    expect(read(join(app.backup, 'Contents', 'version'))).toBe('old app')
    expect(existsSync(join(app.backup, 'Contents', 'stale'))).toBe(false)
  })

  test('installs an item that has nothing installed yet, without a backup', () => {
    const { tgmcp, app } = layout()
    rmSync(app.current, { recursive: true })
    const swap = swapAll([tgmcp, app])
    expect(appVersion(app)).toBe('new app')
    expect(existsSync(app.backup)).toBe(false)
    swap.undo()
    expect(read(tgmcp.current)).toBe('old tgmcp')
    expect(existsSync(app.current)).toBe(false)
    expect(read(join(app.staged, 'Contents', 'version'))).toBe('new app')
  })

  test('a failure on the second item puts the first back', () => {
    const { tgmcp, app } = layout()
    const fs = failing({ rename: (from, to) => from === app.staged && to === app.current })
    expect(() => swapAll([tgmcp, app], fs)).toThrow(`rename ${app.staged} failed`)
    expect(read(tgmcp.current)).toBe('old tgmcp')
    expect(appVersion(app)).toBe('old app')
    expect(existsSync(tgmcp.backup)).toBe(false)
    expect(existsSync(app.backup)).toBe(false)
    // The update is still staged for another try.
    expect(read(tgmcp.staged)).toBe('new tgmcp')
    expect(read(join(app.staged, 'Contents', 'version'))).toBe('new app')
  })

  test('a failure while backing up the second item puts the first back', () => {
    const { tgmcp, app } = layout()
    const fs = failing({ rename: (from, to) => from === app.current && to === app.backup })
    expect(() => swapAll([tgmcp, app], fs)).toThrow(`rename ${app.current} failed`)
    expect(read(tgmcp.current)).toBe('old tgmcp')
    expect(appVersion(app)).toBe('old app')
    expect(readdirSync(p('install')).sort()).toEqual(['Telegram MCP.app', 'tgmcp'])
  })

  test('an old backup that cannot be removed fails before anything moves', () => {
    // On Windows the previous version's .old stays locked while that process still runs.
    const { tgmcp, app } = layout()
    mkdirSync(app.backup)
    const renames: string[] = []
    const fs = failing({
      rm: path => path === app.backup,
      rename: from => {
        renames.push(from)
        return false
      },
    })
    expect(() => swapAll([tgmcp, app], fs)).toThrow(`rm ${app.backup} failed`)
    expect(renames).toEqual([])
    expect(read(tgmcp.current)).toBe('old tgmcp')
    expect(appVersion(app)).toBe('old app')
    expect(read(tgmcp.staged)).toBe('new tgmcp')
    expect(read(join(app.staged, 'Contents', 'version'))).toBe('new app')
  })

  test('a failed swap that undoes cleanly throws the original error', () => {
    const { tgmcp, app } = layout()
    const fs = failing({ rename: (from, to) => from === app.staged && to === app.current })
    let thrown: unknown
    try {
      swapAll([tgmcp, app], fs)
    } catch (e) {
      thrown = e
    }
    expect((thrown as Error).message).toBe(`rename ${app.staged} failed`)
  })

  test('if the undo also fails, it keeps going and names what is not back, with the original failure', () => {
    const { tgmcp, app } = layout()
    // The app's staged -> current fails, and then so does putting the app's backup back. The tgmcp must still be restored.
    const fs = failing({ rename: (from, to) => (from === app.staged && to === app.current) || (from === app.backup && to === app.current) })
    let thrown: Error | undefined
    try {
      swapAll([tgmcp, app], fs)
    } catch (e) {
      thrown = e as Error
    }
    expect(thrown).toBeDefined()
    expect(thrown!.message).toContain(`rename ${app.staged} failed`)
    expect(thrown!.message).toContain(app.current)
    expect(thrown!.message).toContain(app.backup)
    expect(thrown!.message).not.toContain(tgmcp.current)
    expect((thrown!.cause as Error).message).toBe(`rename ${app.staged} failed`)
    expect(read(tgmcp.current)).toBe('old tgmcp')
    expect(existsSync(tgmcp.backup)).toBe(false)
    // What could not be put back is still safe in its backup.
    expect(read(join(app.backup, 'Contents', 'version'))).toBe('old app')
  })
})

describe('undo', () => {
  test('after success restores both', () => {
    const { tgmcp, app } = layout()
    const swap = swapAll([tgmcp, app])
    swap.undo()
    expect(read(tgmcp.current)).toBe('old tgmcp')
    expect(appVersion(app)).toBe('old app')
    expect(existsSync(tgmcp.backup)).toBe(false)
    expect(existsSync(app.backup)).toBe(false)
    expect(read(tgmcp.staged)).toBe('new tgmcp')
    expect(read(join(app.staged, 'Contents', 'version'))).toBe('new app')
  })

  test('does nothing the second time', () => {
    const { tgmcp } = layout()
    const swap = swapAll([tgmcp])
    swap.undo()
    swap.undo()
    expect(read(tgmcp.current)).toBe('old tgmcp')
  })

  test('keeps going after a failed step and names what it could not restore', () => {
    const { tgmcp, app } = layout()
    // Undo runs in reverse, so the app comes first; its new folder cannot be moved out of the way.
    const swap = swapAll([tgmcp, app], failing({ rename: (from, to) => from === app.current && to === app.staged }))
    let thrown: Error | undefined
    try {
      swap.undo()
    } catch (e) {
      thrown = e as Error
    }
    expect(thrown).toBeDefined()
    expect(thrown!.message).toContain(app.current)
    expect(thrown!.message).toContain(app.backup)
    expect(thrown!.message).not.toContain(tgmcp.current)
    // The tgmcp after it was still restored, and the app's original is still safe.
    expect(read(tgmcp.current)).toBe('old tgmcp')
    expect(read(join(app.backup, 'Contents', 'version'))).toBe('old app')
  })
})

describe('backupName', () => {
  test('is .previous on macOS and Linux, .old on Windows', () => {
    expect(backupName('/opt/tgmcp', 'darwin')).toBe('/opt/tgmcp.previous')
    expect(backupName('/opt/Telegram MCP.app', 'darwin')).toBe('/opt/Telegram MCP.app.previous')
    expect(backupName('/opt/tgmcp', 'linux')).toBe('/opt/tgmcp.previous')
    expect(backupName('C:\\tgmcp\\tgmcp.exe', 'win32')).toBe('C:\\tgmcp\\tgmcp.exe.old')
  })

  test('defaults to this platform', () => {
    expect(backupName('x')).toBe(process.platform === 'win32' ? 'x.old' : 'x.previous')
  })
})

describe('cleanOldBackups', () => {
  test('on Windows, deletes the .old beside each path', () => {
    mkdirSync(p('install'), { recursive: true })
    const exe = p('install', 'tgmcp.exe')
    const tray = p('install', 'TelegramMCPTray.exe')
    for (const f of [exe, tray, `${exe}.old`, `${tray}.old`, p('install', 'other.old')]) writeFileSync(f, 'x')
    cleanOldBackups([exe, tray], 'win32')
    expect(readdirSync(p('install')).sort()).toEqual(['TelegramMCPTray.exe', 'other.old', 'tgmcp.exe'])
  })

  test('elsewhere, leaves everything alone', () => {
    mkdirSync(p('install'), { recursive: true })
    const exe = p('install', 'tgmcp')
    writeFileSync(`${exe}.old`, 'x')
    cleanOldBackups([exe], 'linux')
    expect(existsSync(`${exe}.old`)).toBe(true)
  })

  test('ignores errors, such as a missing file or folder', () => {
    expect(() => cleanOldBackups([p('nowhere', 'tgmcp.exe'), p('also-missing.exe')], 'win32')).not.toThrow()
  })
})
