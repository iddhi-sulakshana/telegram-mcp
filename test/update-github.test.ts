import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VERSION } from '../src/shared/runtime'
import { UPDATE_REPO } from '../src/update/release'
import { ALLOWED_HOSTS, defaultGitHubDeps, downloadTo, fetchLatest, getAllowed, type GitHubDeps } from '../src/update/github'

const API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`

/** A fetcher that answers from a map of URL to Response and records what it was asked. */
function fake(responses: Record<string, Response>) {
  const calls: { url: string; init: RequestInit }[] = []
  const deps: GitHubDeps = {
    userAgent: 'tgmcp/test',
    fetcher: async (url, init) => {
      calls.push({ url, init })
      const res = responses[url]
      if (!res) throw new Error(`unexpected request to ${url}`)
      return res
    },
  }
  return { deps, calls }
}

const redirect = (to: string, status = 302) => new Response(null, { status, headers: { location: to } })
const text = (s: string) => new Response(s)

/** A body that arrives in chunks and carries no content-length, like a chunked transfer. */
function streamOf(total: number, chunk = 1024): Response {
  let sent = 0
  return new Response(
    new ReadableStream({
      pull(c) {
        const n = Math.min(chunk, total - sent)
        if (n <= 0) return c.close()
        sent += n
        c.enqueue(new Uint8Array(n).fill(97))
      },
    }),
  )
}

const dirs: string[] = []
afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'tgmcp-github-'))
  dirs.push(d)
  return d
}

describe('where a fetch may go', () => {
  test('the allow-list is the four GitHub hosts', () => {
    expect([...ALLOWED_HOSTS].sort()).toEqual(
      ['api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'].sort(),
    )
  })

  test("refuses a redirect to a host that isn't GitHub's", async () => {
    const { deps, calls } = fake({ [API]: redirect('https://evil.example/x') })
    await expect(getAllowed(API, deps, 1024)).rejects.toThrow('evil.example')
    expect(calls.map(c => c.url)).toEqual([API])
  })

  test('refuses a redirect to plain http, even on a GitHub host', async () => {
    const { deps } = fake({ [API]: redirect('http://github.com/x') })
    await expect(getAllowed(API, deps, 1024)).rejects.toThrow(/https/)
  })

  test('refuses plain http before calling the fetcher', async () => {
    const { deps, calls } = fake({})
    await expect(getAllowed('http://api.github.com/repos/x/y', deps, 1024)).rejects.toThrow(/https/)
    expect(calls).toEqual([])
  })

  test('refuses a first URL on another host before calling the fetcher', async () => {
    const { deps, calls } = fake({})
    await expect(getAllowed('https://evil.example/x', deps, 1024)).rejects.toThrow('evil.example')
    expect(calls).toEqual([])
  })

  test('a look-alike host does not pass for a GitHub one', async () => {
    const { deps, calls } = fake({})
    const lookAlikes: [url: string, host: string][] = [
      ['https://github.com.evil.example/x', 'github.com.evil.example'],
      ['https://evilgithub.com/x', 'evilgithub.com'],
      ['https://github.com:8443/x', 'github.com:8443'],
    ]
    for (const [url, host] of lookAlikes) {
      await expect(getAllowed(url, deps, 1024)).rejects.toThrow(`refusing ${host}: not a GitHub host`)
    }
    expect(calls).toEqual([])
  })

  test('follows a redirect to release-assets.githubusercontent.com', async () => {
    const asset = 'https://github.com/x/y/releases/download/v1.4.0/tgmcp.tar.xz'
    const cdn = 'https://release-assets.githubusercontent.com/abc?sig=1'
    const { deps, calls } = fake({ [asset]: redirect(cdn), [cdn]: text('archive bytes') })
    const body = await getAllowed(asset, deps, 1024)
    expect(new TextDecoder().decode(body)).toBe('archive bytes')
    expect(calls.map(c => c.url)).toEqual([asset, cdn])
  })

  test('resolves a relative Location against the URL that sent it', async () => {
    const { deps, calls } = fake({
      'https://github.com/a/b': redirect('/c/d', 301),
      'https://github.com/c/d': text('ok'),
    })
    expect(new TextDecoder().decode(await getAllowed('https://github.com/a/b', deps, 16))).toBe('ok')
    expect(calls[1]?.url).toBe('https://github.com/c/d')
  })

  test('never lets fetch follow a redirect itself', async () => {
    const { deps, calls } = fake({ [API]: text('{}') })
    await getAllowed(API, deps, 1024)
    expect(calls[0]?.init.redirect).toBe('manual')
  })

  test('gives up after five redirects', async () => {
    const hop = (n: number) => `https://github.com/hop/${n}`
    const map: Record<string, Response> = {}
    for (let i = 0; i <= 6; i++) map[hop(i)] = redirect(hop(i + 1))
    await expect(getAllowed(hop(0), fake(map).deps, 1024)).rejects.toThrow(/redirect/)
    // Five redirects, then a body, is fine.
    const ok: Record<string, Response> = {}
    for (let i = 0; i < 5; i++) ok[hop(i)] = redirect(hop(i + 1))
    ok[hop(5)] = text('done')
    expect(new TextDecoder().decode(await getAllowed(hop(0), fake(ok).deps, 1024))).toBe('done')
  })

  test('a redirect without a Location is an error', async () => {
    const { deps } = fake({ [API]: new Response(null, { status: 302 }) })
    await expect(getAllowed(API, deps, 1024)).rejects.toThrow(/Location/)
  })

  test('a non-2xx answer throws and carries its status', async () => {
    const { deps } = fake({ [API]: new Response('nope', { status: 500 }) })
    await expect(getAllowed(API, deps, 1024)).rejects.toMatchObject({ status: 500 })
  })
})

describe('size caps', () => {
  test('stops at the size cap', async () => {
    const { deps } = fake({ [API]: streamOf(4097) })
    await expect(getAllowed(API, deps, 4096)).rejects.toThrow(/4096/)
  })

  test('takes a body of exactly the cap', async () => {
    const { deps } = fake({ [API]: streamOf(4096) })
    expect((await getAllowed(API, deps, 4096)).byteLength).toBe(4096)
  })

  test('refuses a content-length over the cap without reading the body', async () => {
    let read = false
    // highWaterMark 0: nothing is pulled until someone reads.
    const body = new ReadableStream(
      {
        pull(c) {
          read = true
          c.close()
        },
      },
      { highWaterMark: 0 },
    )
    const { deps } = fake({ [API]: new Response(body, { headers: { 'content-length': '5000' } }) })
    await expect(getAllowed(API, deps, 4096)).rejects.toThrow(/4096/)
    expect(read).toBe(false)
  })

  test('a lying content-length does not widen the cap', async () => {
    const res = streamOf(5000)
    res.headers.set('content-length', '10')
    const { deps } = fake({ [API]: res })
    await expect(getAllowed(API, deps, 4096)).rejects.toThrow(/4096/)
  })
})

describe('the latest release', () => {
  const release = {
    tag_name: 'v9.9.9',
    html_url: `https://github.com/${UPDATE_REPO}/releases/tag/v9.9.9`,
    published_at: '2026-12-01T10:00:00Z',
    draft: false,
    prerelease: false,
    assets: [],
  }

  test('fetchLatest sends the user agent and nothing else identifying', async () => {
    const { deps, calls } = fake({ [API]: new Response(JSON.stringify(release)) })
    const rel = await fetchLatest(deps)
    expect(rel?.version).toBe('9.9.9')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(API)
    expect(calls[0]?.init.headers).toEqual({ 'user-agent': 'tgmcp/test', accept: 'application/vnd.github+json' })
    expect(calls[0]?.init.body).toBeUndefined()
  })

  test('fetchLatest returns null on 404', async () => {
    const { deps } = fake({ [API]: new Response('{"message":"Not Found"}', { status: 404 }) })
    expect(await fetchLatest(deps)).toBeNull()
  })

  test('fetchLatest throws on any other failure', async () => {
    const { deps } = fake({ [API]: new Response('', { status: 503 }) })
    await expect(fetchLatest(deps)).rejects.toThrow(/503/)
  })

  test('fetchLatest returns null for a release we would not install', async () => {
    const { deps } = fake({ [API]: new Response(JSON.stringify({ ...release, prerelease: true })) })
    expect(await fetchLatest(deps)).toBeNull()
  })

  test('fetchLatest stops at 1 MiB', async () => {
    const { deps } = fake({ [API]: streamOf(1024 * 1024 + 1, 64 * 1024) })
    await expect(fetchLatest(deps)).rejects.toThrow(/1048576/)
  })

  test('the default deps use the global fetch and tgmcp/<version>', () => {
    const d = defaultGitHubDeps()
    expect(d.userAgent).toBe(`tgmcp/${VERSION}`)
    expect(typeof d.fetcher).toBe('function')
    expect(d.idleTimeoutMs).toBe(60_000)
  })
})

describe('idle timeout', () => {
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
  const quiet = (fetcher: GitHubDeps['fetcher'], idleTimeoutMs = 50): GitHubDeps => ({ userAgent: 'tgmcp/test', idleTimeoutMs, fetcher })
  /** A 200 whose body never sends anything, or sends `first` and then nothing. */
  const stalled = (first?: Uint8Array) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          if (first) c.enqueue(first)
        },
      }),
    )

  test('gives up when the response headers never arrive', async () => {
    let signal: AbortSignal | null | undefined
    const deps = quiet((_url, init) => {
      signal = init.signal
      return new Promise<Response>(() => {})
    })
    await expect(getAllowed(API, deps, 1024)).rejects.toThrow(/api\.github\.com timed out/)
    expect(signal?.aborted).toBe(true)
  })

  test('gives up on a hop after a redirect, naming that hop', async () => {
    const cdn = 'https://release-assets.githubusercontent.com/abc'
    const deps = quiet(url => (url === API ? Promise.resolve(redirect(cdn)) : new Promise<Response>(() => {})))
    await expect(getAllowed(API, deps, 1024)).rejects.toThrow(/release-assets\.githubusercontent\.com timed out/)
  })

  test('gives up when the body stops sending', async () => {
    const deps = quiet(async () => stalled())
    await expect(getAllowed(API, deps, 1024)).rejects.toThrow(/api\.github\.com timed out/)
  })

  test('gives up when the body stops after a first chunk', async () => {
    const deps = quiet(async () => stalled(new Uint8Array(10)))
    await expect(getAllowed(API, deps, 1024)).rejects.toThrow(/timed out/)
  })

  test('the clock restarts with every chunk, so a slow but steady body finishes', async () => {
    // Five chunks 60 ms apart take longer than the 200 ms timeout in all, but none is overdue.
    let sent = 0
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(c) {
          await sleep(60)
          c.enqueue(new Uint8Array(10))
          if (++sent === 5) c.close()
        },
      },
      { highWaterMark: 0 },
    )
    const deps = quiet(async () => new Response(body), 200)
    expect((await getAllowed(API, deps, 1024)).byteLength).toBe(50)
  })

  test('fetchLatest gives up too', async () => {
    await expect(fetchLatest(quiet(async () => stalled()))).rejects.toThrow(/timed out/)
  })

  test('downloadTo gives up on a stalled body and removes the partial file', async () => {
    const dest = join(tmp(), 'partial')
    await expect(downloadTo(API, dest, 1024, quiet(async () => stalled(new Uint8Array(10))))).rejects.toThrow(/timed out/)
    expect(existsSync(dest)).toBe(false)
  })
})

describe('downloadTo', () => {
  test('streams the body to the file, through an allowed redirect', async () => {
    const url = 'https://github.com/x/y/releases/download/v1.4.0/a.tar.xz'
    const cdn = 'https://objects.githubusercontent.com/z'
    const { deps } = fake({ [url]: redirect(cdn), [cdn]: streamOf(10_000, 777) })
    const dest = join(tmp(), 'a.tar.xz')
    await downloadTo(url, dest, 20_000, deps)
    expect(readFileSync(dest).byteLength).toBe(10_000)
  })

  test('leaves no partial file when the body outgrows the cap', async () => {
    const { deps } = fake({ [API]: streamOf(5000) })
    const dest = join(tmp(), 'big')
    await expect(downloadTo(API, dest, 4096, deps)).rejects.toThrow(/4096/)
    expect(existsSync(dest)).toBe(false)
  })

  test('refuses a host that is not GitHub before writing anything', async () => {
    const { deps } = fake({})
    const dest = join(tmp(), 'x')
    await expect(downloadTo('https://evil.example/x', dest, 1024, deps)).rejects.toThrow('evil.example')
    expect(existsSync(dest)).toBe(false)
  })
})
