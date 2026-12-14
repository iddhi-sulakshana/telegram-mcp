import { describe, expect, test } from 'bun:test'
import { tl } from '@mtcute/bun'
import { signIn } from '../src/login'

const prompts = { phone: async () => '+94770000000', code: async () => '12345', password: async () => 'pw' }

/** Clients that each start() with the next outcome; events records what happened, in order. */
function clients(outcomes: (() => Promise<{ name: string }>)[]) {
  const events: string[] = []
  let n = 0
  const open = async () => {
    const i = ++n
    events.push(`open ${i}`)
    return {
      start: () => {
        events.push(`start ${i}`)
        const next = outcomes[i - 1]
        if (!next) throw new Error(`no outcome for client ${i}`)
        return next()
      },
      destroy: async () => {
        events.push(`destroy ${i}`)
      },
    }
  }
  const discard = () => events.push('discard')
  return { events, open, discard }
}

const fail = (e: Error) => () => Promise.reject(e)
const ok = (name: string) => () => Promise.resolve({ name })

describe('signIn (tgmcp login)', () => {
  test('a session Telegram killed (AUTH_KEY_DUPLICATED) is thrown away and the sign-in starts over', async () => {
    const c = clients([fail(new tl.RpcError(406, 'AUTH_KEY_DUPLICATED')), ok('Me')])
    const log: string[] = []
    const me = await signIn({ open: c.open, discard: c.discard, prompts, log: m => log.push(m) })
    expect(me).toEqual({ name: 'Me' })
    // The dead client is closed before session.db goes, so nothing holds it open.
    expect(c.events).toEqual(['open 1', 'start 1', 'destroy 1', 'discard', 'open 2', 'start 2', 'destroy 2'])
    expect(log.join('\n')).toContain('AUTH_KEY_DUPLICATED')
  })

  test('a session that works is kept', async () => {
    const c = clients([ok('Me')])
    expect(await signIn({ open: c.open, discard: c.discard, prompts, log: () => {} })).toEqual({ name: 'Me' })
    expect(c.events).toEqual(['open 1', 'start 1', 'destroy 1'])
  })

  test('other errors fail the login without touching session.db', async () => {
    const c = clients([fail(new tl.RpcError(400, 'PHONE_CODE_INVALID'))])
    await expect(signIn({ open: c.open, discard: c.discard, prompts, log: () => {} })).rejects.toThrow('PHONE_CODE_INVALID')
    expect(c.events).toEqual(['open 1', 'start 1', 'destroy 1'])
  })

  test('starts over only once', async () => {
    const dup = () => new tl.RpcError(406, 'AUTH_KEY_DUPLICATED')
    const c = clients([fail(dup()), fail(dup())])
    await expect(signIn({ open: c.open, discard: c.discard, prompts, log: () => {} })).rejects.toThrow('AUTH_KEY_DUPLICATED')
    expect(c.events).toEqual(['open 1', 'start 1', 'destroy 1', 'discard', 'open 2', 'start 2', 'destroy 2'])
  })
})
