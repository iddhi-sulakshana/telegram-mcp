import { open, rm } from 'node:fs/promises'
import { VERSION } from '../shared/runtime'
import { UPDATE_REPO, parseRelease, type ReleaseInfo } from './release'

/** `fetch`, as a parameter, so tests never touch the network. */
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>

export interface GitHubDeps {
  fetcher: Fetcher
  /** The only thing about this machine that leaves it. */
  userAgent: string
}

export function defaultGitHubDeps(): GitHubDeps {
  return { fetcher: (url, init) => fetch(url, init), userAgent: `tgmcp/${VERSION}` }
}

/** The only hosts a request, or a redirect, may go to. A release asset is served from the last two. */
export const ALLOWED_HOSTS: readonly string[] = [
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]

const MAX_REDIRECTS = 5
const RELEASE_JSON_MAX_BYTES = 1024 * 1024

/** A non-2xx answer, so a caller can tell "no such release" (404) from a failure. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** `raw` (relative to `base`) as a URL, or a throw unless it is https on an allowed host. Compares host:port, so another port fails too. */
function checkUrl(raw: string, base?: URL): URL {
  let u: URL
  try {
    u = new URL(raw, base)
  } catch {
    throw new Error('refusing a URL that does not parse')
  }
  if (u.protocol !== 'https:') throw new Error(`refusing ${u.protocol}//${u.host}: only https is allowed`)
  if (!ALLOWED_HOSTS.includes(u.host)) throw new Error(`refusing ${u.host}: not a GitHub host`)
  return u
}

const tooBig = (maxBytes: number) => new Error(`the response is larger than ${maxBytes} bytes`)

/** The final 2xx response for `url`, after checking every hop. Redirects are followed by hand so none can leave the allow-list. */
async function fetchAllowed(url: string, deps: GitHubDeps, maxBytes: number, accept?: string): Promise<Response> {
  const headers: Record<string, string> = { 'user-agent': deps.userAgent }
  if (accept) headers.accept = accept
  let current = checkUrl(url)
  for (let hops = 0; ; hops++) {
    const res = await deps.fetcher(current.href, { redirect: 'manual', headers })
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel()
      if (hops === MAX_REDIRECTS) throw new Error(`too many redirects (more than ${MAX_REDIRECTS})`)
      const location = res.headers.get('location')
      if (!location) throw new Error(`${current.host} redirected without a Location`)
      current = checkUrl(location, current)
      continue
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new HttpError(res.status, `${current.host} answered ${res.status}`)
    }
    // A declared length is a cheap early out. It isn't trusted: chunks() counts what arrives.
    const declared = res.headers.get('content-length')
    if (declared !== null && Number(declared) > maxBytes) {
      await res.body?.cancel()
      throw tooBig(maxBytes)
    }
    return res
  }
}

/** The body in chunks, throwing as soon as more than `maxBytes` have arrived. */
async function* chunks(res: Response, maxBytes: number): AsyncGenerator<Uint8Array> {
  const reader = res.body?.getReader()
  if (!reader) return
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      total += value.byteLength
      if (total > maxBytes) throw tooBig(maxBytes)
      yield value
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

/**
 * GET `url` and return its body, only from GitHub's hosts over https. Throws on a non-2xx answer
 * and on a body larger than `maxBytes`. `accept` is sent only when given.
 */
export async function getAllowed(url: string, deps: GitHubDeps, maxBytes: number, accept?: string): Promise<Uint8Array> {
  const res = await fetchAllowed(url, deps, maxBytes, accept)
  const parts: Uint8Array[] = []
  for await (const part of chunks(res, maxBytes)) parts.push(part)
  return Buffer.concat(parts)
}

/** The latest published release, or null when there is none (GitHub answers 404) or it isn't one we'd install. */
export async function fetchLatest(deps: GitHubDeps): Promise<ReleaseInfo | null> {
  let body: Uint8Array
  try {
    body = await getAllowed(
      `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`,
      deps,
      RELEASE_JSON_MAX_BYTES,
      'application/vnd.github+json',
    )
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null
    throw e
  }
  return parseRelease(JSON.parse(new TextDecoder().decode(body)))
}

/** Like getAllowed, but streams to `dest` instead of holding the body in memory. A failed download leaves no file. */
export async function downloadTo(url: string, dest: string, maxBytes: number, deps: GitHubDeps): Promise<void> {
  const res = await fetchAllowed(url, deps, maxBytes)
  const file = await open(dest, 'w', 0o600)
  let complete = false
  try {
    for await (const part of chunks(res, maxBytes)) await file.appendFile(part)
    complete = true
  } finally {
    await file.close()
    if (!complete) await rm(dest, { force: true })
  }
}
