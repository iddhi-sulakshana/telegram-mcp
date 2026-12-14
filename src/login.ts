import { isLoggedOutError } from './daemon/telegram'

export interface LoginPrompts {
  phone: () => Promise<string>
  code: () => Promise<string>
  password: () => Promise<string>
}

interface LoginClient<U> {
  start(params: LoginPrompts): Promise<U>
  destroy(): Promise<void>
}

/**
 * `tgmcp login`: signs in on session.db as it is, and closes the client after. mtcute's
 * start() signs in again by itself on a revoked or unregistered session, but not on one whose
 * key Telegram killed (AUTH_KEY_DUPLICATED): that fails the same way on every try. Then the
 * session is thrown away and the sign-in starts over, once, on a fresh one.
 */
export async function signIn<U>(o: {
  /** A client on session.db as it is now. */
  open: () => Promise<LoginClient<U>>
  /** Deletes session.db. */
  discard: () => void
  prompts: LoginPrompts
  log: (msg: string) => void
}): Promise<U> {
  const attempt = async () => {
    const client = await o.open()
    try {
      return await client.start(o.prompts)
    } finally {
      // Closed before any discard, so nothing holds session.db open when it goes.
      await client.destroy()
    }
  }
  try {
    return await attempt()
  } catch (e) {
    if (!isLoggedOutError(e)) throw e
    o.log(`Telegram no longer accepts the saved session (${e instanceof Error ? e.message : String(e)}). Starting a fresh one.`)
  }
  o.discard()
  return attempt()
}
