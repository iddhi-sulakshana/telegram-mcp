import { describe, expect, test } from 'bun:test'
import { tl, type ITelegramStorageProvider, type TelegramClient } from '@mtcute/bun'
import { MtcuteTelegram } from '../src/daemon/telegram'

const me = { type: 'user', id: 1, isBot: false, displayName: 'Me', username: 'me', isSelf: true, isSupport: false, raw: {} }

/** Just enough of a TelegramClient for the supervisor: no network. */
function fakeClient(o: { getMe?: () => Promise<unknown>; call?: () => Promise<unknown> }) {
  const hook = { add: () => {} }
  const client = {
    getMeCalls: 0,
    onConnectionState: hook,
    onNewMessage: hook,
    onHistoryRead: hook,
    onError: hook,
    getMe: () => {
      client.getMeCalls++
      return (o.getMe ?? (async () => me))()
    },
    notifyLoggedIn: async () => {},
    destroy: async () => {},
    call: o.call ?? (async () => ({})),
  }
  return client
}

function supervisor(client: ReturnType<typeof fakeClient>) {
  const log: string[] = []
  const tg = new MtcuteTelegram({
    openStorage: async () => ({}) as ITelegramStorageProvider,
    loadCredentials: async () => ({ apiId: 1, apiHash: 'hash' }),
    log: m => log.push(m),
    tickMs: 10,
    createClient: () => client as unknown as TelegramClient,
  })
  return { tg, log }
}

async function until(cond: () => boolean, ms = 1_000) {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await Bun.sleep(5)
  }
}

const duplicated = () => new tl.RpcError(406, 'AUTH_KEY_DUPLICATED')

describe('MtcuteTelegram: Telegram ending the session', () => {
  test('AUTH_KEY_DUPLICATED at connect stops retrying and asks for tgmcp login', async () => {
    const client = fakeClient({ getMe: () => Promise.reject(duplicated()) })
    const { tg } = supervisor(client)
    tg.start()
    try {
      await until(() => tg.state().phase !== 'starting' && tg.state().phase !== 'connecting')
      const st = tg.state()
      expect(st.phase).toBe('logged_out')
      expect(st.lastError).toContain('AUTH_KEY_DUPLICATED')
      expect(st.lastError).toContain('tgmcp login')
      // A dead key never comes back: no second attempt.
      await Bun.sleep(50)
      expect(client.getMeCalls).toBe(1)
    } finally {
      await tg.stop()
    }
  })

  test('AUTH_KEY_DUPLICATED on the watchdog ping logs out instead of reconnecting', async () => {
    const client = fakeClient({ call: () => Promise.reject(duplicated()) })
    const { tg } = supervisor(client)
    tg.start()
    try {
      await until(() => tg.state().phase === 'logged_out')
      expect(tg.state().lastError).toContain('AUTH_KEY_DUPLICATED')
      expect(tg.state().lastError).toContain('tgmcp login')
      expect(client.getMeCalls).toBe(1)
    } finally {
      await tg.stop()
    }
  })

  test('an error retrying can fix keeps it connecting', async () => {
    const client = fakeClient({ getMe: () => Promise.reject(new Error('getMe timed out after 60s')) })
    const { tg } = supervisor(client)
    tg.start()
    try {
      await until(() => tg.state().lastError !== null)
      expect(tg.state().phase).toBe('connecting')
      expect(tg.state().lastError).toContain('retrying')
    } finally {
      await tg.stop()
    }
  })
})
