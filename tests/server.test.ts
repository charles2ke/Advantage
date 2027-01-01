// @vitest-environment node
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApiServer, rateLimitKey, type ApiOptions } from '../server/app'
import { fileStore, memoryStore, type StateStore } from '../server/store'
import { defaultSettings } from '../src/domain/settings'
import { emptyState } from '../src/state/storage'

const token = 'test-token-'.padEnd(48, 'x')
const authorization = { Authorization: ['Bearer', token].join(' ') }
const json = { 'Content-Type': 'application/json' }

const quoteRequest = {
  productId: 'travel',
  applicant: {
    fullName: 'Sam Okafor',
    email: 'sam@example.com',
    dateOfBirth: '1990-04-04',
    postcode: 'EH1 1AA',
  },
  sumInsured: 5000,
  excess: 75,
  coverageIds: ['gadget'],
  riskAnswers: { destination: 'europe', tripType: 'single' },
}

let clock = new Date('2026-03-01T09:30:00.000Z')
const closers: (() => Promise<void>)[] = []

afterEach(async () => {
  clock = new Date('2026-03-01T09:30:00.000Z')
  while (closers.length > 0) {
    await closers.pop()!()
  }
})

async function start(options: Partial<ApiOptions> = {}) {
  const store = options.store ?? memoryStore()
  const { server } = await createApiServer({ apiToken: token, now: () => clock, ...options, store })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(() => new Promise((resolve) => server.close(() => resolve())))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    store,
    call: (path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, { ...init, headers: { ...authorization, ...init.headers } }),
    raw: (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, init),
  }
}

function post(body: unknown, method = 'POST'): RequestInit {
  return { method, headers: json, body: JSON.stringify(body) }
}

async function buyPolicy(api: Awaited<ReturnType<typeof start>>) {
  const { quote } = await (await api.call('/api/quotes', post(quoteRequest))).json()
  const { policy } = await (await api.call(`/api/quotes/${quote.id}/accept`, { method: 'POST' })).json()
  return { quote, policy }
}

describe('API server', () => {
  it('refuses to start with a short token', async () => {
    await expect(createApiServer({ apiToken: 'short', store: memoryStore() })).rejects.toThrow(
      /at least 32 characters/,
    )
  })

  it('answers public routes without a token and sets security headers', async () => {
    const api = await start()
    const requestLog = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const health = await api.raw('/api/health')
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ status: 'ok' })
      expect(health.headers.get('x-request-id')).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      )
      expect(health.headers.get('x-content-type-options')).toBe('nosniff')
      expect(health.headers.get('cache-control')).toBe('no-store')
      expect(health.headers.get('content-security-policy')).toContain("default-src 'none'")
      expect(JSON.parse(requestLog.mock.calls[0][0])).toMatchObject({
        event: 'http_request',
        method: 'GET',
        route: '^\\/api\\/health$',
        statusCode: 200,
      })
    } finally {
      requestLog.mockRestore()
    }

    const products = await (await api.raw('/api/products')).json()
    expect(products.products.map((product: { id: string }) => product.id)).toEqual(
      defaultSettings.enabledProducts,
    )

    const price = await api.raw('/api/quotes/price', post(quoteRequest))
    expect(price.status).toBe(200)
    expect((await price.json()).premium.total).toBe(94.08)
  })

  it('requires the token for customer data', async () => {
    const api = await start()
    expect((await api.raw('/api/policies')).status).toBe(401)
    const wrong = await api.raw('/api/policies', {
      headers: { Authorization: ['Bearer', `${token}y`].join(' ') },
    })
    expect(wrong.status).toBe(401)
    expect(wrong.headers.get('www-authenticate')).toBe('Bearer')
    expect((await api.call('/api/policies')).status).toBe(200)
  })

  it('quotes, sells, claims and settles through the platform rules', async () => {
    const api = await start()
    const created = await api.call('/api/quotes', post({ ...quoteRequest, existingPolicies: 3 }))
    expect(created.status).toBe(201)
    const { quote } = await created.json()
    expect(quote).toMatchObject({ reference: 'QT-TRAVEL-00001', status: 'open' })
    // The loyalty discount is worked out by the server, not taken from the request.
    expect(quote.input.existingPolicies).toBe(0)
    expect(quote.premium.loyaltyDiscount).toBe(0)

    const accepted = await api.call(`/api/quotes/${quote.id}/accept`, { method: 'POST' })
    expect(accepted.status).toBe(201)
    const { policy } = await accepted.json()
    expect(policy).toMatchObject({ policyNumber: 'ADV-TRAVEL-000001', status: 'active' })

    const again = await api.call(`/api/quotes/${quote.id}/accept`, { method: 'POST' })
    expect(again.status).toBe(409)
    expect((await again.json()).errors).toEqual(['This quote has already been bought.'])
    expect((await api.call(`/api/quotes/${quote.id}`, { method: 'DELETE' })).status).toBe(409)

    clock = new Date('2026-03-05T12:00:00.000Z')
    const claimed = await api.call(
      '/api/claims',
      post({
        policyNumber: policy.policyNumber,
        incidentDate: '2026-03-04',
        description: 'Phone stolen from the hotel room safe',
        amountClaimed: 400,
      }),
    )
    expect(claimed.status).toBe(201)
    const { claim } = await claimed.json()
    expect(claim).toMatchObject({ reference: 'CLM-000001', status: 'submitted' })

    const skipped = await api.call(`/api/claims/${claim.reference}/advance`, post({ status: 'settled' }))
    expect(skipped.status).toBe(409)
    for (const status of ['in_review', 'approved', 'settled']) {
      const advanced = await api.call(
        `/api/claims/${claim.reference}/advance`,
        post({ status, note: `Moved to ${status}` }),
      )
      expect(advanced.status).toBe(200)
    }
    const detail = await (await api.call(`/api/policies/${policy.policyNumber}`)).json()
    expect(detail.claims[0]).toMatchObject({ status: 'settled', settledAmount: 325 })

    const settled = await (await api.call('/api/claims?status=settled')).json()
    expect(settled.claims).toHaveLength(1)
  })

  it('explains why a quote or claim is refused', async () => {
    const api = await start()
    const quote = await api.call(
      '/api/quotes',
      post({ ...quoteRequest, excess: 1, coverageIds: ['jetpack'], riskAnswers: {} }),
    )
    expect(quote.status).toBe(422)
    expect((await quote.json()).errors).toEqual([
      'Choose an excess of 0, 75, 150.',
      'jetpack is not optional cover for Travel insurance.',
    ])

    const unanswered = await api.call('/api/quotes', post({ ...quoteRequest, riskAnswers: {} }))
    expect(unanswered.status).toBe(422)
    expect((await unanswered.json()).errors[0]).toMatch(/^Answer the question/)

    const { policy } = await buyPolicy(api)
    const claim = await api.call(
      '/api/claims',
      post({
        policyNumber: policy.policyNumber,
        incidentDate: '2026-02-01',
        description: 'Too short',
        amountClaimed: 400,
      }),
    )
    expect(claim.status).toBe(422)
    expect((await claim.json()).errors).toEqual([
      'The incident happened before the policy started.',
      'Describe what happened in at least 20 characters.',
    ])
    expect((await api.call('/api/policies/ADV-NOPE-1')).status).toBe(404)
    expect((await api.call('/api/quotes/missing/accept', { method: 'POST' })).status).toBe(404)
  })

  it('cancels with a refund and renews inside the renewal window', async () => {
    const api = await start()
    const { policy } = await buyPolicy(api)
    expect((await api.call(`/api/policies/${policy.policyNumber}/renew`, { method: 'POST' })).status).toBe(409)

    clock = new Date('2027-02-20T09:30:00.000Z')
    const renewed = await api.call(`/api/policies/${policy.policyNumber}/renew`, { method: 'POST' })
    expect(renewed.status).toBe(200)
    expect((await renewed.json()).policy.endDate).toBe('2028-03-01T09:30:00.000Z')

    const cancelled = await api.call(`/api/policies/${policy.policyNumber}/cancel`, { method: 'POST' })
    expect(cancelled.status).toBe(200)
    expect((await cancelled.json()).policy).toMatchObject({ status: 'cancelled', refund: 94.08 })
    expect((await api.call(`/api/policies/${policy.policyNumber}/cancel`, { method: 'POST' })).status).toBe(409)
  })

  it('validates and saves settings', async () => {
    const api = await start()
    const invalid = await api.call('/api/settings', post({ ...defaultSettings, taxRate: 2 }, 'PUT'))
    expect(invalid.status).toBe(422)
    expect((await invalid.json()).errors).toEqual(['Insurance premium tax must be between 0% and 50%.'])

    const saved = await api.call(
      '/api/settings',
      post({ ...defaultSettings, brandName: 'Cover Co', enabledProducts: ['home'] }, 'PUT'),
    )
    expect(saved.status).toBe(200)
    expect((await (await api.call('/api/settings')).json()).settings.brandName).toBe('Cover Co')

    const offSale = await api.call('/api/quotes', post(quoteRequest))
    expect(offSale.status).toBe(422)
    expect((await offSale.json()).errors).toEqual(['Travel insurance is not on sale.'])
  })

  it('backs up and restores the data', async () => {
    const api = await start()
    await buyPolicy(api)
    const backup = await (await api.call('/api/backup')).json()
    expect(backup).toMatchObject({ format: 'advantage-backup', version: 1 })

    const other = await start()
    const restored = await other.call('/api/backup', post(backup))
    expect(restored.status).toBe(200)
    expect((await restored.json()).summary).toMatchObject({ quotes: 1, policies: 1, claims: 0 })
    expect((await (await other.call('/api/policies')).json()).policies).toHaveLength(1)

    const wrong = await other.call('/api/backup', post({ format: 'something-else' }))
    expect(wrong.status).toBe(422)
  })

  it('rejects malformed, oversized and unexpected requests', async () => {
    const api = await start({ maxBodyBytes: 1024 })
    expect((await api.call('/api/claims', { method: 'POST', body: '{}' })).status).toBe(415)
    expect((await api.call('/api/claims', { method: 'POST', headers: json, body: '{bad' })).status).toBe(400)
    const large = await api.call('/api/claims', post({ description: 'x'.repeat(2048) }))
    expect(large.status).toBe(413)
    expect((await api.call('/api/nothing')).status).toBe(404)
    const method = await api.call('/api/health', { method: 'DELETE' })
    expect(method.status).toBe(405)
    expect(method.headers.get('allow')).toBe('GET')
  })

  it('limits the number of requests from one client', async () => {
    const api = await start({ rateLimit: { windowMs: 60_000, max: 2 } })
    expect((await api.raw('/api/health')).status).toBe(200)
    expect((await api.raw('/api/health')).status).toBe(200)
    const limited = await api.raw('/api/health')
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
  })

  it('counts requests behind a proxy by the address the proxy added', async () => {
    const api = await start({ rateLimit: { windowMs: 60_000, max: 1 }, trustProxy: true })
    const from = (forwarded: string) => api.raw('/api/health', { headers: { 'X-Forwarded-For': forwarded } })
    expect((await from('1.1.1.1, 203.0.113.7')).status).toBe(200)
    // A client cannot get a fresh allowance by writing its own address first.
    expect((await from('2.2.2.2, 203.0.113.7')).status).toBe(429)
    expect((await from('203.0.113.8')).status).toBe(200)
  })

  it('groups IPv6 clients by network', () => {
    expect(rateLimitKey('2001:db8:aa:1::5')).toBe('2001:db8:aa:1::/64')
    expect(rateLimitKey('2001:0db8:00aa:0001:ffff:1:2:3')).toBe('2001:db8:aa:1::/64')
    expect(rateLimitKey('2001:db8::1')).toBe('2001:db8:0:0::/64')
    expect(rateLimitKey('::1')).toBe('0:0:0:0::/64')
    expect(rateLimitKey('::ffff:127.0.0.1')).toBe('127.0.0.1')
    expect(rateLimitKey('192.0.2.1')).toBe('192.0.2.1')
  })

  it('only allows the configured browser origins', async () => {
    const api = await start({ allowedOrigins: ['https://charles2ke.github.io'] })
    const allowed = await api.raw('/api/quotes', {
      method: 'OPTIONS',
      headers: { Origin: 'https://charles2ke.github.io' },
    })
    expect(allowed.status).toBe(204)
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://charles2ke.github.io')
    expect(allowed.headers.get('access-control-allow-headers')).toContain('Authorization')

    const response = await api.raw('/api/health', { headers: { Origin: 'https://charles2ke.github.io' } })
    expect(response.headers.get('x-request-id')).toBeTruthy()
    expect(response.headers.get('access-control-expose-headers')).toBe('X-Request-Id')

    const error = await api.raw('/api/missing', { headers: { Origin: 'https://charles2ke.github.io' } })
    expect(error.status).toBe(404)
    expect(error.headers.get('access-control-expose-headers')).toBe('X-Request-Id')

    const other = await api.raw('/api/health', { headers: { Origin: 'https://evil.example' } })
    expect(other.headers.get('access-control-allow-origin')).toBeNull()
    expect(other.headers.get('access-control-expose-headers')).toBeNull()
  })

  it('hands out unique references to concurrent requests', async () => {
    const api = await start()
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => api.call('/api/quotes', post(quoteRequest))),
    )
    const references = await Promise.all(
      responses.map(async (response) => (await response.json()).quote.reference),
    )
    expect(new Set(references).size).toBe(20)
  })

  it('does not apply a change that could not be saved', async () => {
    const failing: StateStore = {
      load: async () => emptyState,
      save: async () => {
        throw Object.assign(new Error('disk full, private data'), { code: 'ENOSPC' })
      },
    }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const api = await start({ store: failing })
      const response = await api.call('/api/quotes', post(quoteRequest))
      expect(response.status).toBe(503)
      expect(JSON.parse(errors.mock.calls[0][0])).toMatchObject({
        event: 'state_save_failed',
        requestId: response.headers.get('x-request-id'),
        errorType: 'Error',
        errorCode: 'ENOSPC',
      })
      expect(errors.mock.calls[0][0]).not.toContain('private data')
      expect((await (await api.call('/api/quotes')).json()).quotes).toEqual([])
    } finally {
      errors.mockRestore()
    }
  })

  it('correlates concurrent persistence failures with their own request logs', async () => {
    let saves = 0
    const api = await start({
      store: {
        load: async () => emptyState,
        save: async () => {
          const code = saves++ === 0 ? 'ENOSPC' : 'EACCES'
          await new Promise<void>((resolve) => setImmediate(resolve))
          throw Object.assign(new Error('private data'), { code })
        },
      },
    })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const requests = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const responses = await Promise.all(
        Array.from({ length: 2 }, () => api.call('/api/quotes', post(quoteRequest))),
      )
      const ids = responses.map((response) => response.headers.get('x-request-id'))
      expect(ids.every((id) => id !== null)).toBe(true)
      expect(new Set(ids).size).toBe(2)
      const failures = errors.mock.calls.map(([entry]) => JSON.parse(entry))
      const logs = requests.mock.calls.map(([entry]) => JSON.parse(entry))
      expect(failures).toHaveLength(2)
      expect(logs).toHaveLength(2)
      expect(failures.map((failure) => failure.errorCode).sort()).toEqual(['EACCES', 'ENOSPC'])
      for (const response of responses) {
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({ errors: ['The change could not be saved. Try again later.'] })
        const requestId = response.headers.get('x-request-id')
        expect(failures.filter((failure) => failure.requestId === requestId)).toHaveLength(1)
        expect(failures.find((failure) => failure.requestId === requestId)).toMatchObject({
          event: 'state_save_failed',
          errorType: 'Error',
        })
        expect(logs.find((log) => log.requestId === requestId)).toMatchObject({
          event: 'http_request',
          statusCode: 503,
        })
      }
      expect(JSON.stringify(failures)).not.toContain('private data')
      expect(JSON.stringify(failures)).not.toContain(token)
      expect((await (await api.call('/api/quotes')).json()).quotes).toEqual([])
    } finally {
      errors.mockRestore()
      requests.mockRestore()
    }
  })

  it('logs safe diagnostics for unexpected request failures', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const api = await start({
        newId: () => {
          throw Object.assign(new Error('private data'), { code: 'private code' })
        },
      })
      const response = await api.call('/api/quotes', post(quoteRequest))
      expect(response.status).toBe(500)
      const log = JSON.parse(errors.mock.calls[0][0])
      expect(log).toMatchObject({ event: 'request_failed', requestId: response.headers.get('x-request-id'), errorType: 'Error' })
      expect(log.errorLocation).toMatch(/^server\/app\.ts:\d+:\d+$/)
      expect(log.errorCode).toBeUndefined()
      expect(errors.mock.calls[0][0]).not.toContain('private')
      expect(await response.json()).toEqual({ errors: ['Something went wrong. Try again later.'] })
    } finally {
      errors.mockRestore()
    }
  })
})

describe('fileStore', () => {
  let directory = ''

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  it('keeps the data between restarts in a file only the owner can read', async () => {
    directory = await mkdtemp(join(tmpdir(), 'advantage-'))
    const path = join(directory, 'nested', 'data.json')
    const first = await start({ store: fileStore(path) })
    await buyPolicy(first)
    expect((await stat(path)).mode & 0o777).toBe(0o600)

    const second = await start({ store: fileStore(path) })
    const { policies } = await (await second.call('/api/policies')).json()
    expect(policies).toHaveLength(1)
    const { quote } = await (await second.call('/api/quotes', post(quoteRequest))).json()
    expect(quote.reference).toBe('QT-TRAVEL-00002')
  })

  it('starts empty without a file and refuses to overwrite a file it cannot read', async () => {
    directory = await mkdtemp(join(tmpdir(), 'advantage-'))
    const path = join(directory, 'data.json')
    expect(await fileStore(path).load()).toEqual(emptyState)

    await writeFile(path, 'not json')
    await expect(fileStore(path).load()).rejects.toThrow(/cannot be read/)
    expect(await readFile(path, 'utf8')).toBe('not json')

    await writeFile(path, JSON.stringify(emptyState))
    expect((await fileStore(path).load()).quotes).toEqual([])
  })
})
