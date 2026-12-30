import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync('src/offline.js', 'utf8')

type WorkerEvent = {
  waitUntil?: (promise: Promise<unknown>) => void
  respondWith?: (promise: Promise<unknown>) => void
}

type WorkerHandler = (event: WorkerEvent) => void

function createCacheStorage() {
  const entries = new Map<string, Map<string, { url: string }>>()
  return {
    async open(name: string) {
      if (!entries.has(name)) entries.set(name, new Map())
      const cache = entries.get(name)!
      return {
        async addAll(requests: { url: string }[]) {
          for (const request of requests) cache.set(request.url, { url: request.url })
        },
        async match(url: string) {
          return cache.get(url)
        },
      }
    },
    async keys() {
      return [...entries.keys()]
    },
    async delete(name: string) {
      return entries.delete(name)
    },
  }
}

function createWorker(scope: string, version: string, caches: ReturnType<typeof createCacheStorage>) {
  const handlers = new Map<string, WorkerHandler>()
  const self = {
    registration: { scope },
    clients: { claim: vi.fn().mockResolvedValue(undefined) },
    addEventListener(type: string, handler: WorkerHandler) {
      handlers.set(type, handler)
    },
  }
  class Request {
    readonly url: string

    constructor(url: string) {
      this.url = url
    }
  }

  runInNewContext(
    source.replace('__VERSION__', version).replace('__FILES__', JSON.stringify(['./'])),
    {
      self,
      caches,
      Request,
      URL: globalThis.URL,
      fetch: vi.fn().mockRejectedValue(new Error('offline')),
      setTimeout: () => 0,
    },
  )

  return { handlers }
}

async function runLifecycle(worker: ReturnType<typeof createWorker>, type: string) {
  let pending: Promise<unknown> | undefined
  worker.handlers.get(type)!({
    waitUntil(promise) {
      pending = promise
    },
  })
  await pending
}

describe('offline service worker', () => {
  it('only removes older caches from its own registration scope', async () => {
    const caches = createCacheStorage()
    const firstScope = createWorker('https://example.test/first/', 'old', caches)
    await runLifecycle(firstScope, 'install')

    const otherScope = createWorker('https://example.test/first/-child/', 'current', caches)
    await runLifecycle(otherScope, 'install')
    const otherCache = (await caches.keys())[1]

    const updatedScope = createWorker('https://example.test/first/', 'new', caches)
    await runLifecycle(updatedScope, 'install')
    const updatedCache = (await caches.keys())[2]

    await runLifecycle(updatedScope, 'activate')

    expect(await caches.keys()).toEqual([otherCache, updatedCache])
  })

  it('serves the cached app shell for an offline index.html navigation', async () => {
    const scope = 'https://example.test/app/'
    const caches = createCacheStorage()
    const worker = createWorker(scope, 'current', caches)
    await runLifecycle(worker, 'install')

    const navigation: WorkerEvent & {
      request: { method: string; mode: string; url: string }
      response?: Promise<unknown>
    } = {
      request: {
        method: 'GET',
        mode: 'navigate',
        url: `${scope}index.html?from=saved-link`,
      },
      respondWith(promise) {
        this.response = promise
      },
    }
    worker.handlers.get('fetch')!(navigation)

    await expect(navigation.response).resolves.toEqual({ url: scope })
  })
})
