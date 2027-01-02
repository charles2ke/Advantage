// @vitest-environment node
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createApiServer, rateLimitKey, type ApiOptions } from '../server/app'
import { fileStore, memoryStore, readServerState, type ServerState, type StateStore } from '../server/store'
import { previewRenewal } from '../src/domain/policies'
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

const motorQuoteRequest = {
  productId: 'auto',
  applicant: {
    fullName: 'Alex Turner',
    email: 'alex@example.com',
    dateOfBirth: '1986-01-01',
    postcode: 'M1 2AB',
  },
  sumInsured: 150000,
  excess: 500,
  coverageIds: [],
  riskAnswers: { usage: 'social', claims: 'none', parking: 'driveway' },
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
    server,
    call: (path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, { ...init, headers: { ...authorization, ...init.headers } }),
    raw: (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, init),
  }
}

function post(body: unknown, method = 'POST'): RequestInit {
  return { method, headers: json, body: JSON.stringify(body) }
}

async function buyPolicy(
  api: Awaited<ReturnType<typeof start>>,
  frequency?: 'annual' | 'monthly',
) {
  const { quote } = await (await api.call('/api/quotes', post(quoteRequest))).json()
  const acceptance = frequency ? post({ frequency }) : { method: 'POST' }
  const { policy } = await (await api.call(`/api/quotes/${quote.id}/accept`, acceptance)).json()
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
    const health = await api.raw('/api/health')
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: 'ok' })
    expect(health.headers.get('x-content-type-options')).toBe('nosniff')
    expect(health.headers.get('cache-control')).toBe('no-store')
    expect(health.headers.get('content-security-policy')).toContain("default-src 'none'")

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
    expect(
      (
        await api.call(`/api/policies/${policy.policyNumber}/renew/preview`, {
          method: 'POST',
        })
      ).status,
    ).toBe(409)

    clock = new Date('2027-02-20T09:30:00.000Z')
    const firstRenewal = await (
      await api.call(`/api/policies/${policy.policyNumber}/renew/preview`, { method: 'POST' })
    ).json()
    const changedSettings = await api.call(
      '/api/settings',
      post({ ...defaultSettings, taxRate: 0.2 }, 'PUT'),
    )
    expect(changedSettings.status).toBe(200)
    const staleRenewal = await api.call(
      `/api/policies/${policy.policyNumber}/renew`,
      post({ agreedPremium: firstRenewal.preview }),
    )
    expect(staleRenewal.status).toBe(422)
    const unchanged = await api.call(`/api/policies/${policy.policyNumber}`)
    expect(unchanged.status).toBe(200)
    expect((await unchanged.json()).policy.endDate).toBe(policy.endDate)

    const renewal = await (
      await api.call(`/api/policies/${policy.policyNumber}/renew/preview`, { method: 'POST' })
    ).json()
    const renewed = await api.call(
      `/api/policies/${policy.policyNumber}/renew`,
      post({ agreedPremium: renewal.preview }),
    )
    expect(renewed.status).toBe(200)
    expect((await renewed.json()).policy.endDate).toBe('2028-03-01T09:30:00.000Z')

    const firstCancellation = await (
      await api.call(`/api/policies/${policy.policyNumber}/cancel/preview`, { method: 'POST' })
    ).json()
    clock = new Date('2027-02-25T09:30:00.000Z')
    const staleCancellation = await api.call(
      `/api/policies/${policy.policyNumber}/cancel`,
      post({ agreedBalance: firstCancellation.preview.balance }),
    )
    expect(staleCancellation.status).toBe(422)
    const cancellation = await (
      await api.call(`/api/policies/${policy.policyNumber}/cancel/preview`, { method: 'POST' })
    ).json()
    const cancelled = await api.call(
      `/api/policies/${policy.policyNumber}/cancel`,
      post({ agreedBalance: cancellation.preview.balance }),
    )
    expect(cancelled.status).toBe(200)
    expect((await cancelled.json()).policy).toMatchObject({
      status: 'cancelled',
      refund: cancellation.preview.refund,
    })
    expect(
      (
        await api.call(
          `/api/policies/${policy.policyNumber}/cancel`,
          post({ agreedBalance: cancellation.preview.balance }),
        )
      ).status,
    ).toBe(409)
  })

  it('accepts body-less cancellations while validating supplied agreements', async () => {
    const api = await start()
    const { policy } = await buyPolicy(api, 'monthly')
    const path = `/api/policies/${policy.policyNumber}/cancel`
    clock = new Date('2026-03-15T09:30:00.000Z')

    expect((await api.call(path, post({}))).status).toBe(422)
    expect((await api.call(path, post(null))).status).toBe(422)
    expect((await api.call(path, { method: 'POST', body: 'not json' })).status).toBe(415)
    expect((await api.call(path, { method: 'POST', headers: json, body: '{' })).status).toBe(400)

    const { preview } = await (await api.call(`${path}/preview`, { method: 'POST' })).json()
    const cancelled = await api.call(path, { method: 'POST' })
    expect(cancelled.status).toBe(200)
    expect((await cancelled.json()).policy).toMatchObject({
      status: 'cancelled',
      refund: preview.refund,
    })
    expect((await api.call(path, { method: 'POST', headers: json })).status).toBe(409)
  })

  it('accepts body-less renewals using current terms while validating supplied bodies', async () => {
    const api = await start()
    const { policy } = await buyPolicy(api, 'monthly')
    const path = `/api/policies/${policy.policyNumber}/renew`
    expect((await api.call(path, { method: 'POST' })).status).toBe(409)
    clock = new Date('2027-02-20T09:30:00.000Z')

    expect((await api.call(path, post({}))).status).toBe(422)
    expect((await api.call(path, post(null))).status).toBe(422)
    expect((await api.call(path, { method: 'POST', body: 'not json' })).status).toBe(415)
    expect((await api.call(path, { method: 'POST', headers: json, body: '{' })).status).toBe(400)

    const before = await (await api.call(`${path}/preview`, { method: 'POST' })).json()
    expect((await api.call('/api/settings', post({ ...defaultSettings, monthlyLoading: 0.2 }, 'PUT'))).status).toBe(200)
    expect((await api.call(path, post({ agreedPremium: before.preview }))).status).toBe(422)
    const { preview } = await (await api.call(`${path}/preview`, { method: 'POST' })).json()
    expect(preview.premium.monthly).not.toBe(before.preview.premium.monthly)
    const renewed = await api.call(path, { method: 'POST', headers: json })
    expect(renewed.status).toBe(200)
    expect((await renewed.json()).policy).toMatchObject({
      endDate: preview.endDate,
      premium: preview.premium,
    })
    expect((await api.call(path, { method: 'POST' })).status).toBe(409)
  })

  it('uses the updated terms when a body-less renewal waits for another change', async () => {
    const backing = memoryStore()
    let pause = false
    let saving!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => { saving = resolve })
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const store: StateStore = {
      load: () => backing.load(),
      save: async (state) => {
        if (pause) {
          pause = false
          saving()
          await blocked
        }
        await backing.save(state)
      },
    }
    const api = await start({ store })
    const { policy } = await buyPolicy(api, 'monthly')
    clock = new Date('2027-02-20T09:30:00.000Z')
    const settings = { ...defaultSettings, monthlyLoading: 0.2 }
    const expected = previewRenewal(policy, { on: clock, settings, existingPolicies: 0 })
    const path = `/api/policies/${policy.policyNumber}/renew`
    pause = true
    const update = api.call('/api/settings', post(settings, 'PUT'))
    await started
    const arrived = new Promise<void>((resolve) => {
      api.server.prependOnceListener('request', () => resolve())
    })
    const renewal = api.call(path, { method: 'POST' })
    try {
      await arrived
    } finally {
      release()
    }
    expect((await update).status).toBe(200)
    const response = await renewal
    expect(response.status).toBe(200)
    expect((await response.json()).policy.premium).toEqual(expected.premium)
  })

  it('confirms the monthly-loaded renewal breakdown and uses execution time for a lapsed renewal', async () => {
    const api = await start()
    const { policy } = await buyPolicy(api, 'monthly')
    clock = new Date('2027-02-20T09:30:00.000Z')
    const malformed = await api.call(
      `/api/policies/${policy.policyNumber}/renew`,
      post({
        agreedPremium: {
          lapsed: 'false',
          startDate: {},
          endDate: [],
          premium: {},
          terms: null,
        },
      }),
    )
    expect(malformed.status).toBe(422)
    const original = await (
      await api.call(`/api/policies/${policy.policyNumber}/renew/preview`, { method: 'POST' })
    ).json()

    const changedSettings = await api.call(
      '/api/settings',
      post({ ...defaultSettings, monthlyLoading: 0.2 }, 'PUT'),
    )
    expect(changedSettings.status).toBe(200)
    const stale = await api.call(
      `/api/policies/${policy.policyNumber}/renew`,
      post({ agreedPremium: original.preview }),
    )
    expect(stale.status).toBe(422)

    const fresh = await (
      await api.call(`/api/policies/${policy.policyNumber}/renew/preview`, { method: 'POST' })
    ).json()
    expect(fresh.preview.premium.total).toBe(original.preview.premium.total)
    expect(fresh.preview.premium.monthly).not.toBe(original.preview.premium.monthly)

    clock = new Date('2027-03-02T09:30:00.000Z')
    const lapsed = await (
      await api.call(`/api/policies/${policy.policyNumber}/renew/preview`, { method: 'POST' })
    ).json()
    expect(lapsed.preview.lapsed).toBe(true)
    clock = new Date('2027-03-02T09:31:00.000Z')
    const renewed = await api.call(
      `/api/policies/${policy.policyNumber}/renew`,
      post({ agreedPremium: lapsed.preview }),
    )
    expect(renewed.status).toBe(200)
    expect((await renewed.json()).policy.startDate).toBe(clock.toISOString())
  })

  it('rejects a renewal preview when a new policy changes the loyalty discount', async () => {
    const api = await start()
    const { policy } = await buyPolicy(api)
    clock = new Date('2027-02-20T09:30:00.000Z')
    const previous = await (
      await api.call(`/api/policies/${policy.policyNumber}/renew/preview`, { method: 'POST' })
    ).json()

    await buyPolicy(api)
    const rejected = await api.call(
      `/api/policies/${policy.policyNumber}/renew`,
      post({ agreedPremium: previous.preview }),
    )
    expect(rejected.status).toBe(422)
    const after = await (
      await api.call(`/api/policies/${policy.policyNumber}/renew/preview`, { method: 'POST' })
    ).json()
    expect(after.preview.premium.loyaltyDiscount).toBeGreaterThan(
      previous.preview.premium.loyaltyDiscount,
    )
    expect((await (await api.call(`/api/policies/${policy.policyNumber}`)).json()).policy.endDate)
      .toBe(policy.endDate)
  })

  it('preserves the established refund for cancellation after an early renewal', async () => {
    const api = await start()
    const { policy } = await buyPolicy(api)
    clock = new Date('2027-02-20T09:30:00.000Z')

    const renewal = await (
      await api.call(`/api/policies/${policy.policyNumber}/renew/preview`, { method: 'POST' })
    ).json()
    expect(
      (
        await api.call(
          `/api/policies/${policy.policyNumber}/renew`,
          post({ agreedPremium: renewal.preview }),
        )
      ).status,
    ).toBe(200)
    const cancellation = await (
      await api.call(`/api/policies/${policy.policyNumber}/cancel/preview`, { method: 'POST' })
    ).json()
    const cancelled = await api.call(
      `/api/policies/${policy.policyNumber}/cancel`,
      post({ agreedBalance: cancellation.preview.balance }),
    )

    expect((await cancelled.json()).policy.refund).toBe(96.4)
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

  it('uses the configured market locale in adjustment validation', async () => {
    const api = await start()
    const settings = await api.call(
      '/api/settings',
      post({ ...defaultSettings, market: 'DE' }, 'PUT'),
    )
    expect(settings.status).toBe(200)

    const created = await api.call(
      '/api/quotes',
      post({
        ...quoteRequest,
        applicant: { ...quoteRequest.applicant, postcode: '10115' },
      }),
    )
    expect(created.status).toBe(201)
    const { quote } = await created.json()
    const accepted = await api.call(`/api/quotes/${quote.id}/accept`, { method: 'POST' })
    expect(accepted.status).toBe(201)
    const { policy } = await accepted.json()
    const preview = await api.call(
      `/api/policies/${policy.policyNumber}/adjustments/preview`,
      post({ sumInsured: 1 }),
    )
    expect(preview.status).toBe(422)
    const [error] = (await preview.json()).errors
    expect(error).toContain('500')
    expect(error).toContain('25.000')
    expect(error).not.toContain('£25,000')

    const change = { sumInsured: 10000 }
    const validPreview = await api.call(
      `/api/policies/${policy.policyNumber}/adjustments/preview`,
      post(change),
    )
    expect(validPreview.status).toBe(200)
    const { preview: agreedPreview } = await validPreview.json()
    const applied = await api.call(
      `/api/policies/${policy.policyNumber}/adjustments`,
      post({ ...change, agreedPreview }),
    )
    expect(applied.status).toBe(200)
    const [endorsement] = (await applied.json()).policy.endorsements
    expect(endorsement.changes[0].to).toContain('10.000')
  })

  it('rejects non-positive anchored motor premiums on preview and confirmation', async () => {
    const api = await start()
    const created = await api.call('/api/quotes', post(motorQuoteRequest))
    const { quote } = await created.json()
    const accepted = await api.call(`/api/quotes/${quote.id}/accept`, { method: 'POST' })
    const { policy } = await accepted.json()
    api.store.saved.policies[0] = {
      ...api.store.saved.policies[0],
      premium: { ...policy.premium, total: 1, monthly: 1 },
    }

    const path = `/api/policies/${policy.policyNumber}`
    const preview = await api.call(`${path}/adjustments/preview`, post({ sumInsured: 2000 }))
    expect(preview.status).toBe(422)
    expect((await preview.json()).errors).toContain(
      'This change would make the premium for a period of cover non-positive and cannot be made.',
    )

    const confirmation = await api.call(path + '/adjustments', post({ sumInsured: 2000 }))
    expect(confirmation.status).toBe(422)
    expect((await confirmation.json()).errors).toContain(
      'This change would make the premium for a period of cover non-positive and cannot be made.',
    )
    expect(api.store.saved.policies[0].sumInsured).toBe(150000)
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

    const other = await api.raw('/api/health', { headers: { Origin: 'https://evil.example' } })
    expect(other.headers.get('access-control-allow-origin')).toBeNull()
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
        throw new Error('disk full')
      },
    }
    const original = console.error
    console.error = () => {}
    try {
      const api = await start({ store: failing })
      const response = await api.call('/api/quotes', post(quoteRequest))
      expect(response.status).toBe(503)
      expect((await (await api.call('/api/quotes')).json()).quotes).toEqual([])
    } finally {
      console.error = original
    }
  })
})

describe('fileStore', () => {
  let directory = ''

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  it('raises shared sequences to counters kept in customer books', () => {
    const state = readServerState({
      ...emptyState,
      sequences: { quote: 1, policy: 2, claim: 3 },
      customers: [
        {
          id: 'customer-1',
          name: 'Ana',
          email: 'ana@example.com',
          passwordHash: 'hash',
          createdAt: '2026-03-01T09:30:00.000Z',
          sessions: [],
          quotes: [],
          policies: [],
          claims: [],
          dismissedNotifications: [],
          sequences: { quote: 8, policy: 12, claim: 5 },
        },
      ],
    })
    expect(state?.sequences).toEqual({ quote: 8, policy: 12, claim: 5 })
  })

  it.each([
    ['quotes collection', { quotes: {} }],
    ['quote record', { quotes: [null] }],
    ['policy record', { policies: [null] }],
    ['claim record', { claims: [null] }],
    ['dismissed notification record', { dismissedNotifications: [null] }],
    ['notification record', { notified: [null] }],
    ['sequence collection', { sequences: [] }],
    ['sequence counter', { sequences: { quote: -1 } }],
    [
      'customer session record',
      {
        customers: [
          {
            id: 'customer-1',
            name: 'Ana',
            email: 'ana@example.com',
            passwordHash: 'hash',
            createdAt: '2026-03-01T09:30:00.000Z',
            sessions: [null],
          },
        ],
      },
    ],
    [
      'customer session collection',
      {
        customers: [
          {
            id: 'customer-1',
            name: 'Ana',
            email: 'ana@example.com',
            passwordHash: 'hash',
            createdAt: '2026-03-01T09:30:00.000Z',
            sessions: {},
          },
        ],
      },
    ],
    [
      'customer book collection',
      {
        customers: [
          {
            id: 'customer-1',
            name: 'Ana',
            email: 'ana@example.com',
            passwordHash: 'hash',
            createdAt: '2026-03-01T09:30:00.000Z',
            quotes: {},
          },
        ],
      },
    ],
    [
      'customer book record',
      {
        customers: [
          {
            id: 'customer-1',
            name: 'Ana',
            email: 'ana@example.com',
            passwordHash: 'hash',
            createdAt: '2026-03-01T09:30:00.000Z',
            quotes: [null],
          },
        ],
      },
    ],
    [
      'customer sequence counter',
      {
        customers: [{
          id: 'customer-1', name: 'Ana', email: 'ana@example.com',
          passwordHash: 'hash', createdAt: '2026-03-01T09:30:00.000Z',
          sequences: { quote: 'invalid' },
        }],
      },
    ],
  ])('refuses a malformed %s instead of dropping it', (_description, malformed) => {
    expect(readServerState({ ...emptyState, ...malformed })).toBeUndefined()
  })

  it.each(['quotes', 'policies', 'claims'] as const)(
    'rejects malformed %s in customer books without rewriting the file',
    async (collection) => {
      directory = await mkdtemp(join(tmpdir(), 'advantage-'))
      const path = join(directory, 'data.json')
      const raw = JSON.stringify({
        ...emptyState,
        customers: [{
          id: 'customer-1', name: 'Ana', email: 'ana@example.com',
          passwordHash: 'hash', createdAt: '2026-03-01T09:30:00.000Z',
          [collection]: [{}],
        }],
      })
      await writeFile(path, raw)
      await expect(fileStore(path).load()).rejects.toThrow(/cannot be read/)
      expect(await readFile(path, 'utf8')).toBe(raw)
    },
  )

  it('continues reading legacy state with omitted optional collections', () => {
    const legacy: Record<string, unknown> = { ...emptyState }
    delete legacy.dismissedNotifications
    delete legacy.customers
    delete legacy.notified

    expect(readServerState(legacy)).toMatchObject({
      quotes: [],
      policies: [],
      claims: [],
      dismissedNotifications: [],
      notified: [],
      customers: [],
    })
  })

  it('reconciles references in a large book without overflowing function arguments', () => {
    const quotes = Array.from({ length: 150_000 }, (_, index) => ({
      reference: `QT-${index + 1}`,
    })) as unknown as ServerState['quotes']

    expect(memoryStore({ ...emptyState, quotes }).saved.sequences.quote).toBe(150_000)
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
