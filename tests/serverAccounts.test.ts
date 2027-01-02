// @vitest-environment node
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApiServer, type ApiOptions } from '../server/app'
import { fileEvidenceStore, memoryEvidenceStore } from '../server/evidence'
import { webhookMailer, type Mail } from '../server/mail'
import { fileStore, memoryStore, readServerState, type StateStore } from '../server/store'
import { MS_PER_DAY } from '../src/domain/dates'
import { appReducer } from '../src/state/appReducer'
import { emptyState } from '../src/state/storage'

const operatorToken = 'operator-'.padEnd(48, 'x')
const password = 'correct horse battery'
const quoteRequest = {
  productId: 'auto',
  applicant: {
    fullName: 'Sam Okafor',
    email: 'sam@example.com',
    dateOfBirth: '1990-04-04',
    postcode: 'EH1 1AA',
  },
  sumInsured: 20000,
  excess: 500,
  coverageIds: [],
  riskAnswers: { usage: 'social', claims: 'none', parking: 'garage' },
}

let clock = new Date('2026-03-01T09:30:00.000Z')
const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  clock = new Date('2026-03-01T09:30:00.000Z')
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

function client(base: string, token?: string) {
  return async (method: string, path: string, body?: unknown) => {
    const isFile = body instanceof Uint8Array
    const response = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: ['Bearer', token].join(' ') } : {}),
        ...(body === undefined || isFile ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : isFile ? (body as BodyInit) : JSON.stringify(body),
    })
    const type = response.headers.get('content-type') ?? ''
    return {
      status: response.status,
      headers: response.headers,
      body: type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer()),
    }
  }
}

async function start(options: Partial<ApiOptions> = {}) {
  const store = options.store ?? memoryStore()
  const { server, sendReminders } = await createApiServer({
    apiToken: operatorToken,
    now: () => clock,
    loginLimit: { windowMs: 60_000, max: 100 },
    allowRegistration: true,
    ...options,
    store,
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const anyone = client(base)
  return {
    base,
    anyone,
    sendReminders,
    operator: client(base, operatorToken),
    register: async (email: string) => {
      const { body, status } = await anyone('POST', '/account', { name: 'A customer', email, password })
      expect(status).toBe(201)
      return { call: client(base, body.token), id: body.customer.id as string, token: body.token as string }
    },
  }
}

type Call = ReturnType<typeof client>

async function buy(call: Call, payment?: object) {
  const { quote } = (await call('POST', '/quotes', quoteRequest)).body
  const { policy } = (await call('POST', `/quotes/${quote.id}/accept`, payment)).body
  return { quote, policy }
}

const photo = new Uint8Array([1, 2, 3, 4])

function claimOn(policyNumber: string) {
  return {
    id: 'claim-1',
    policyNumber,
    incidentDate: '2026-03-01',
    description: 'The rear bumper was hit in a car park.',
    amountClaimed: 900,
    attachments: [{ id: 'photo-1', name: 'bumper.jpg', type: 'image/jpeg', size: photo.length }],
  }
}

describe('Customer accounts', () => {
  it('rejects new claims with attachment details but no evidence id', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const { policy } = await buy(ana.call)
    const input = {
      ...claimOn(policy.policyNumber),
      attachments: [{
        name: 'bumper.jpg',
        type: 'image/jpeg',
        size: photo.length,
      }],
    }

    const created = await ana.call('POST', '/claims', input)
    expect(created.status).toBe(422)
    expect(created.body.errors).toContain('Each new attachment needs an id of its own.')
  })

  it('protects claim evidence during and after review', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const { policy } = await buy(ana.call)

    const submitted = await ana.call('POST', '/claims', claimOn(policy.policyNumber))
    expect(submitted.status).toBe(201)
    const reference = submitted.body.claim.reference
    expect((await ana.call('PUT', '/claims/claim-1/evidence/photo-1', photo)).status).toBe(204)

    expect(
      (await api.operator(
        'POST',
        `/claims/${reference}/advance?customer=${ana.id}`,
        { status: 'in_review', note: 'Review started.' },
      )).status,
    ).toBe(200)
    expect(
      (await ana.call('DELETE', '/claims/claim-1/evidence/photo-1')).status,
    ).toBe(409)

    const removable = { ...claimOn(policy.policyNumber), id: 'claim-2', attachments: [{
      id: 'photo-2',
      name: 'second.jpg',
      type: 'image/jpeg',
      size: photo.length,
    }] }
    const created = await ana.call('POST', '/claims', removable)
    expect(created.status).toBe(201)
    expect((await ana.call('PUT', '/claims/claim-2/evidence/photo-2', photo)).status).toBe(204)
    expect((await ana.call('DELETE', '/claims/claim-2/evidence/photo-2')).status).toBe(204)
  })

  it('does not advance claims until declared evidence is stored', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const { policy } = await buy(ana.call)
    const created = await ana.call('POST', '/claims', claimOn(policy.policyNumber))
    expect(created.status).toBe(201)
    const reference = created.body.claim.reference

    expect(
      (await api.operator(
        'POST',
        `/claims/${reference}/advance?customer=${ana.id}`,
        { status: 'in_review', note: 'Review started.' },
      )).status,
    ).toBe(409)

    expect((await ana.call('PUT', '/claims/claim-1/evidence/photo-1', photo)).status).toBe(204)
    expect(
      (await api.operator(
        'POST',
        `/claims/${reference}/advance?customer=${ana.id}`,
        { status: 'in_review', note: 'Review started.' },
      )).status,
    ).toBe(200)
  })

  it('allows a missing evidence file to be declined and legacy details-only attachments to advance', async () => {
    const store = memoryStore()
    const api = await start({ store })
    const ana = await api.register('ana@example.com')
    const { policy } = await buy(ana.call)

    const declined = await ana.call('POST', '/claims', claimOn(policy.policyNumber))
    expect(declined.status).toBe(201)
    expect(
      (await api.operator(
        'POST',
        `/claims/${declined.body.claim.reference}/advance?customer=${ana.id}`,
        { status: 'declined', note: 'Evidence was not supplied.' },
      )).status,
    ).toBe(200)

    const legacy = await ana.call('POST', '/claims', {
      ...claimOn(policy.policyNumber),
      id: 'legacy-claim',
    })
    expect(legacy.status).toBe(201)
    const customer = store.saved.customers?.find((item) => item.id === ana.id)
    const claim = customer?.claims.find((item) => item.id === 'legacy-claim')
    if (!claim?.attachments?.[0]) throw new Error('Legacy claim attachment was not found')
    delete claim.attachments[0].id

    expect(
      (await api.operator(
        'POST',
        `/claims/${legacy.body.claim.reference}/advance?customer=${ana.id}`,
        { status: 'in_review', note: 'Review legacy details.' },
      )).status,
    ).toBe(200)
  })

  it('keeps each customer’s quotes, policies, claims and files from every other customer', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const ben = await api.register('ben@example.com')
    const { quote, policy } = await buy(ana.call)
    const open = (await ana.call('POST', '/quotes', quoteRequest)).body.quote
    const { claim } = (await ana.call('POST', '/claims', claimOn(policy.policyNumber))).body
    expect((await ana.call('PUT', '/claims/claim-1/evidence/photo-1', photo)).status).toBe(204)

    // Nothing is listed.
    for (const [path, key] of [['/quotes', 'quotes'], ['/policies', 'policies'], ['/claims', 'claims']]) {
      expect((await ana.call('GET', path)).body[key].length).toBeGreaterThan(0)
      expect((await ben.call('GET', path)).body[key]).toEqual([])
    }
    const { state } = (await ben.call('GET', '/state')).body
    expect(state).toMatchObject({ quotes: [], policies: [], claims: [] })

    // Knowing the identifiers does not help.
    const number = policy.policyNumber
    const adjustmentPreview = await ben.call(
      'POST',
      `/policies/${number}/adjustments/preview`,
      { excess: 1000 },
    )
    const attempts: [string, string, unknown?][] = [
      ['GET', `/policies/${number}`],
      ['POST', `/policies/${number}/cancel`],
      ['POST', `/policies/${number}/renew`],
      [
        'POST',
        `/policies/${number}/adjustments`,
        { excess: 1000, agreedPreview: adjustmentPreview.body.preview },
      ],
      ['POST', `/policies/${number}/adjustments/preview`, { excess: 1000 }],
      ['POST', `/policies/${number}/payments`, { instalmentId: '2026-03-01-1' }],
      ['PUT', `/policies/${number}/payment-method`, { type: 'card', lastFour: '4242' }],
      ['POST', `/quotes/${open.id}/accept`],
      ['DELETE', `/quotes/${quote.id}`],
      ['GET', '/claims/claim-1/evidence/photo-1'],
      ['PUT', '/claims/claim-1/evidence/photo-1', photo],
    ]
    for (const [method, path, body] of attempts) {
      expect((await ben.call(method, path, body)).status, `${method} ${path}`).toBe(404)
    }
    expect((await ben.call('POST', '/claims', claimOn(number))).status).toBe(422)

    // Nor do the operator's routes, or naming another customer.
    for (const [method, path, body] of [
      ['POST', `/claims/${claim.reference}/advance`, { status: 'in_review' }],
      ['GET', '/customers'],
      ['PUT', `/customers/${ana.id}/password`, { password: 'another password' }],
      ['GET', '/backup'],
      ['PUT', '/settings', {}],
      ['GET', `/policies?customer=${ana.id}`],
    ] as [string, string, unknown?][]) {
      expect((await ben.call(method, path, body)).status, `${method} ${path}`).toBe(403)
    }
    expect((await ana.call('GET', `/policies/${number}`)).body.policy.status).toBe('active')
  })

  it('rejects a reused endorsement id against the latest serialized policy state', async () => {
    const api = await start()
    const customer = await api.register('ana@example.com')
    const { policy } = await buy(customer.call)
    const path = `/policies/${policy.policyNumber}/adjustments`
    const [lower, higher] = await Promise.all([
      customer.call('POST', `${path}/preview`, { sumInsured: 25000 }),
      customer.call('POST', `${path}/preview`, { sumInsured: 30000 }),
    ])

    const results = await Promise.all([
      customer.call('POST', path, {
        id: 'same-change',
        sumInsured: 25000,
        agreedPreview: lower.body.preview,
      }),
      customer.call('POST', path, {
        id: 'same-change',
        sumInsured: 30000,
        agreedPreview: higher.body.preview,
      }),
    ])
    expect(results.map((result) => result.status).sort()).toEqual([200, 409])
    const saved = (await customer.call('GET', `/policies/${policy.policyNumber}`)).body.policy
    expect([25000, 30000]).toContain(saved.sumInsured)
    expect(saved.endorsements).toHaveLength(1)
  })

  it('revalidates evidence upload when the session changes while it waits', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const { policy } = await buy(ana.call)
    await ana.call('POST', '/claims', claimOn(policy.policyNumber))

    const pending = httpRequest(`${api.base}/api/claims/claim-1/evidence/photo-1`, {
      method: 'PUT',
      headers: {
        Authorization: ['Bearer', ana.token].join(' '),
        'Content-Type': 'application/octet-stream',
        'Content-Length': photo.length,
        Expect: '100-continue',
      },
    })
    const answered = new Promise<number | undefined>((resolve, reject) => {
      pending.on('error', reject)
      pending.on('response', (response) => {
        response.resume()
        resolve(response.statusCode)
      })
    })
    await new Promise<void>((resolve) => {
      pending.on('continue', resolve)
      pending.flushHeaders()
    })
    expect((await ana.call('DELETE', '/session')).status).toBe(204)
    pending.end(photo)
    expect(await answered).toBe(401)
  })

  it('accepts an identical evidence retry but rejects replacement bytes', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const { policy } = await buy(ana.call)
    await ana.call('POST', '/claims', claimOn(policy.policyNumber))
    const path = '/claims/claim-1/evidence/photo-1'

    expect((await ana.call('PUT', path, photo)).status).toBe(204)
    expect((await ana.call('PUT', path, photo)).status).toBe(204)
    expect((await ana.call('PUT', path, new Uint8Array([9, 9, 9, 9]))).status).toBe(409)
  })

  it('serializes a discard after an in-progress upload and releases the attachment', async () => {
    const files = memoryEvidenceStore()
    let release!: () => void
    let started!: () => void
    const waiting = new Promise<void>((resolve) => { release = resolve })
    const writing = new Promise<void>((resolve) => { started = resolve })
    const api = await start({
      evidence: {
        ...files,
        async add(key, bytes) {
          started()
          await waiting
          return files.add(key, bytes)
        },
      },
    })
    const ana = await api.register('ana@example.com')
    const ben = await api.register('ben@example.com')
    const { policy } = await buy(ana.call)
    await ana.call('POST', '/claims', claimOn(policy.policyNumber))
    const path = '/claims/claim-1/evidence/photo-1'

    const upload = ana.call('PUT', path, photo)
    await writing
    const discard = ana.call('DELETE', path)
    expect((await ben.call('DELETE', path)).status).toBe(404)
    release()
    expect((await upload).status).toBe(204)
    expect((await discard).status).toBe(204)
    expect((await ana.call('GET', path)).status).toBe(404)
    expect((await ana.call('DELETE', path)).status).toBe(204)
  })

  it('retries evidence cleanup after a storage removal failure', async () => {
    const files = memoryEvidenceStore()
    const remove = vi
      .fn((key: string) => files.remove(key))
      .mockRejectedValueOnce(new Error('cleanup unavailable'))
    const api = await start({ evidence: { ...files, remove } })
    const ana = await api.register('ana@example.com')
    const { policy } = await buy(ana.call)
    await ana.call('POST', '/claims', claimOn(policy.policyNumber))
    const path = '/claims/claim-1/evidence/photo-1'
    expect((await ana.call('PUT', path, photo)).status).toBe(204)

    expect((await ana.call('DELETE', path)).status).toBe(500)
    // The record is already released; only the bytes are left to clean up.
    expect((await ana.call('GET', path)).status).toBe(404)
    const [key] = remove.mock.calls[0]
    expect(await files.read(key)).not.toBeNull()
    expect((await ana.call('DELETE', path)).status).toBe(204)
    expect(await files.read(key)).toBeFalsy()
  })

  it('keeps the stored file when releasing the attachment cannot be saved', async () => {
    const store = memoryStore()
    const api = await start({ store })
    const ana = await api.register('ana@example.com')
    const { policy } = await buy(ana.call)
    await ana.call('POST', '/claims', claimOn(policy.policyNumber))
    const path = '/claims/claim-1/evidence/photo-1'
    expect((await ana.call('PUT', path, photo)).status).toBe(204)

    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined)
    vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk full'))
    expect((await ana.call('DELETE', path)).status).toBeGreaterThanOrEqual(500)
    expect((await ana.call('GET', path)).status).toBe(200)
  })

  it('does not block other writes while evidence is being stored', async () => {
    const files = memoryEvidenceStore()
    let release!: () => void
    let started!: () => void
    let bothStarted!: () => void
    let count = 0
    const waiting = new Promise<void>((resolve) => { release = resolve })
    const writing = new Promise<void>((resolve) => { started = resolve })
    const bothWriting = new Promise<void>((resolve) => { bothStarted = resolve })
    const api = await start({
      evidence: {
        ...files,
        async add(key, bytes) {
          started()
          if (++count === 2) bothStarted()
          await waiting
          return files.add(key, bytes)
        },
      },
    })
    const ana = await api.register('ana@example.com')
    const ben = await api.register('ben@example.com')
    const { policy } = await buy(ana.call)
    await ana.call('POST', '/claims', claimOn(policy.policyNumber))
    const path = '/claims/claim-1/evidence/photo-1'
    const first = ana.call('PUT', path, photo)
    await writing

    try {
      const quote = await Promise.race([
        ben.call('POST', '/quotes', quoteRequest),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Quote was blocked by evidence')), 1000)),
      ])
      expect(quote.status).toBe(201)
      const second = ana.call('PUT', path, new Uint8Array([9, 9, 9, 9]))
      await bothWriting
      release()
      expect((await Promise.all([first, second])).map((result) => result.status).sort()).toEqual([204, 409])
      expect([...(await ana.call('GET', path)).body]).toEqual([...photo])
    } finally {
      release()
      await first
    }
  })

  it('returns a stored file only with its owner’s credentials, and never replaces it', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const { policy } = await buy(ana.call)
    await ana.call('POST', '/claims', claimOn(policy.policyNumber))
    const path = '/claims/claim-1/evidence/photo-1'

    expect((await ana.call('GET', path)).status).toBe(404)
    expect((await ana.call('PUT', path, new Uint8Array(3))).status).toBe(422)
    expect((await ana.call('PUT', path, photo)).status).toBe(204)
    expect((await ana.call('PUT', path, new Uint8Array(4))).status).toBe(409)
    expect((await api.anyone('GET', path)).status).toBe(401)

    const file = await ana.call('GET', path)
    expect([...file.body]).toEqual([...photo])
    expect(file.headers.get('content-type')).toBe('application/octet-stream')
    expect(file.headers.get('content-disposition')).toBe('attachment')
    // The operator assesses the claim, so can see its files.
    expect((await api.operator('GET', `${path}?customer=${ana.id}`)).status).toBe(200)
    expect((await api.operator('GET', path)).status).toBe(404)
  })

  it('lets two customers use the same ids without their files meeting', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const ben = await api.register('ben@example.com')
    const other = new Uint8Array([9, 9, 9, 9])
    for (const [customer, bytes] of [[ana, photo], [ben, other]] as const) {
      const { policy } = await buy(customer.call)
      expect((await customer.call('POST', '/claims', claimOn(policy.policyNumber))).status).toBe(201)
      expect((await customer.call('PUT', '/claims/claim-1/evidence/photo-1', bytes)).status).toBe(204)
    }
    expect([...(await ana.call('GET', '/claims/claim-1/evidence/photo-1')).body]).toEqual([...photo])
    expect([...(await ben.call('GET', '/claims/claim-1/evidence/photo-1')).body]).toEqual([...other])
    const twice = await ana.call('POST', '/claims', claimOn('ADV-AUTO-000001'))
    expect(twice.status).toBe(409)
  })

  it('signs in and out, and changes the password', async () => {
    const store = memoryStore()
    const api = await start({ store })
    const { call, token } = await api.register('Ana@Example.com')
    expect(JSON.stringify(store.saved)).not.toContain(token)
    expect(JSON.stringify(store.saved)).not.toContain(password)
    expect((await call('GET', '/account')).body.customer).toMatchObject({ email: 'ana@example.com' })

    const again = await api.anyone('POST', '/account', { name: 'Eve', email: 'ANA@example.com', password })
    expect(again.status).toBe(409)
    const weak = await api.anyone('POST', '/account', { name: '', email: 'nope', password: 'short' })
    expect(weak.status).toBe(422)
    expect(weak.body.errors).toHaveLength(3)

    const wrong = await api.anyone('POST', '/session', { email: 'ana@example.com', password: 'wrong' })
    const unknown = await api.anyone('POST', '/session', { email: 'eve@example.com', password })
    expect(wrong.status).toBe(401)
    expect(unknown).toMatchObject({ status: 401, body: wrong.body })

    const signedIn = await api.anyone('POST', '/session', { email: 'ana@example.com ', password })
    const second = client(api.base, signedIn.body.token)
    expect((await second('GET', '/state')).status).toBe(200)

    const change = { currentPassword: 'not it at all', password: 'a brand new password' }
    expect((await second('PUT', '/account/password', change)).status).toBe(403)
    expect((await second('PUT', '/account/password', { ...change, currentPassword: password })).status).toBe(204)
    // The other device is signed out and the old password no longer works.
    expect((await call('GET', '/state')).status).toBe(401)
    expect((await second('GET', '/state')).status).toBe(200)
    expect((await api.anyone('POST', '/session', { email: 'ana@example.com', password })).status).toBe(401)

    expect((await second('DELETE', '/session')).status).toBe(204)
    expect((await second('GET', '/state')).status).toBe(401)
  })

  it.each([
    { meanwhile: 'the operator resets the password', status: 409, current: 'given by the operator' },
    { meanwhile: 'the session signs out', status: 401, current: password },
  ])('refuses a password change under way when $meanwhile', async ({ status, current }) => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const change = JSON.stringify({ currentPassword: password, password: 'a stale new password' })
    const pending = httpRequest(`${api.base}/api/account/password`, {
      method: 'PUT',
      headers: {
        Authorization: ['Bearer', ana.token].join(' '),
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(change),
        Expect: '100-continue',
      },
    })
    const answered = new Promise<number | undefined>((resolve, reject) => {
      pending.on('error', reject)
      pending.on('response', (response) => {
        response.resume()
        resolve(response.statusCode)
      })
    })
    await new Promise<void>((resolve) => {
      pending.on('continue', resolve)
      pending.flushHeaders()
    })
    const meanwhile =
      current === password
        ? await ana.call('DELETE', '/session')
        : await api.operator('PUT', `/customers/${ana.id}/password`, { password: current })
    expect(meanwhile.status).toBe(204)
    pending.end(change)
    expect(await answered).toBe(status)
    expect(
      (await api.anyone('POST', '/session', { email: 'ana@example.com', password: current })).status,
    ).toBe(201)
  })

  it('ends sessions after twelve hours', async () => {
    const api = await start()
    const { call } = await api.register('ana@example.com')
    clock = new Date(clock.getTime() + 12 * 60 * 60 * 1000 - 1000)
    expect((await call('GET', '/state')).status).toBe(200)
    clock = new Date(clock.getTime() + 1000)
    expect((await call('GET', '/state')).status).toBe(401)
  })

  it('shares the account password-guess limit between sign-in and password changes', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const ben = await api.register('ben@example.com')
    const change = { currentPassword: 'a wrong password', password: 'a new valid password' }

    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await ana.call('PUT', '/account/password', change)).status).toBe(403)
      expect((await api.anyone('POST', '/session', {
        email: 'ana@example.com', password: 'a wrong password',
      })).status).toBe(401)
    }
    expect((await ana.call('PUT', '/account/password', change)).status).toBe(429)
    expect((await api.anyone('POST', '/session', {
      email: 'ana@example.com', password,
    })).status).toBe(429)
    expect((await ben.call('PUT', '/account/password', change)).status).toBe(403)
  })

  it('limits password guesses by address and by account', async () => {
    const api = await start({ loginLimit: { windowMs: 60_000, max: 2 } })
    const guess = (email: string) => api.anyone('POST', '/session', { email, password: 'guess' })
    expect((await guess('ana@example.com')).status).toBe(401)
    expect((await guess('ben@example.com')).status).toBe(401)
    expect((await guess('other@example.com')).status).toBe(429)

    const other = await start()
    await other.register('ana@example.com')
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await other.anyone('POST', '/session', { email: 'ana@example.com', password: 'guess' })
    }
    const right = await other.anyone('POST', '/session', { email: 'ana@example.com', password })
    expect(right.status).toBe(429)
  })

  it('limits each account per client without locking out other clients', async () => {
    const api = await start({ trustProxy: true })
    const ana = await api.register('ana@example.com')
    const send = async (address: string, method: string, path: string, body: object, token?: string) =>
      fetch(`${api.base}/api${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': address,
          ...(token ? { Authorization: ['Bearer', token].join(' ') } : {}),
        },
        body: JSON.stringify(body),
      })
    const login = { email: 'ANA@example.com', password: 'wrong password' }
    const change = { currentPassword: 'wrong password', password: 'a new valid password' }
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await send('2001:db8:1:2::1', 'POST', '/session', login)).status).toBe(401)
      expect((await send('2001:db8:1:2::2', 'PUT', '/account/password', change, ana.token)).status).toBe(403)
    }
    expect((await send('2001:db8:1:2::3', 'POST', '/session', { ...login, password })).status).toBe(429)
    expect((await send('2001:db8:1:2::3', 'PUT', '/account/password', change, ana.token)).status).toBe(429)
    expect((await send('2001:db8:1:3::1', 'PUT', '/account/password', change, ana.token)).status).toBe(403)
    expect((await send('2001:db8:1:3::1', 'POST', '/session', { ...login, password })).status).toBe(201)
  })

  it('gives the operator every customer’s records', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const { policy } = await buy(ana.call)
    const { claim } = (await ana.call('POST', '/claims', claimOn(policy.policyNumber))).body
    expect((await ana.call('PUT', '/claims/claim-1/evidence/photo-1', photo)).status).toBe(204)

    const { customers } = (await api.operator('GET', '/customers')).body
    expect(customers).toEqual([
      expect.objectContaining({ id: ana.id, email: 'ana@example.com', policies: 1, openClaims: 1 }),
    ])
    expect(JSON.stringify(customers)).not.toContain('scrypt')
    // The operator's own book stays separate.
    expect((await api.operator('GET', '/policies')).body.policies).toEqual([])
    const advance = `/claims/${claim.reference}/advance?customer=${ana.id}`
    expect((await api.operator('POST', advance, { status: 'in_review' })).status).toBe(200)
    expect((await ana.call('GET', '/claims')).body.claims[0].status).toBe('in_review')
    expect((await api.operator('GET', '/policies?customer=nobody')).status).toBe(404)

    const reset = { password: 'given by the operator' }
    expect((await api.operator('PUT', `/customers/${ana.id}/password`, reset)).status).toBe(204)
    expect((await ana.call('GET', '/state')).status).toBe(401)
    expect((await api.anyone('POST', '/session', { email: 'ana@example.com', ...reset })).status).toBe(201)
  })

  it('can stop taking new accounts', async () => {
    const api = await start({ allowRegistration: undefined })
    const refused = await api.anyone('POST', '/account', { name: 'Ana', email: 'ana@example.com', password })
    expect(refused.status).toBe(403)

    const enabled = await start({ allowRegistration: true })
    const accepted = await enabled.anyone('POST', '/account', {
      name: 'Ana',
      email: 'ana@example.com',
      password,
    })
    expect(accepted.status).toBe(201)
  })

  it('only allows HTTP mail webhooks on loopback', () => {
    for (const url of ['http://localhost:3000/mail', 'http://127.0.0.1:3000/mail', 'http://[::1]:3000/mail']) {
      expect(() => webhookMailer(url)).not.toThrow()
    }
    expect(() => webhookMailer('https://mail.example.com/hook')).not.toThrow()
    for (const url of ['http://mail.example.com/hook', 'http://127.0.0.1.evil/hook', 'ftp://localhost/hook']) {
      expect(() => webhookMailer(url)).toThrow()
    }
  })

  it('shares reference numbers and leaves customers alone when a backup is restored', async () => {
    const api = await start()
    await buy(api.operator)
    const backup = (await api.operator('GET', '/backup')).body
    const ana = await api.register('ana@example.com')
    const { policy } = await buy(ana.call)
    expect(policy.policyNumber).toBe('ADV-AUTO-000002')

    expect((await api.operator('POST', '/backup', backup)).status).toBe(200)
    expect((await ana.call('GET', '/policies')).body.policies).toHaveLength(1)
    expect((await buy(api.operator)).policy.policyNumber).toBe('ADV-AUTO-000003')
    const mine = (await api.operator('GET', `/backup?customer=${ana.id}`)).body
    expect((await api.operator('POST', '/backup', mine)).status).toBe(409)
  })

  it('preserves current settings when restoring a customer backup', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const before = await api.operator('PUT', '/settings', {
      ...((await api.operator('GET', '/settings')).body.settings),
      brandName: 'Customer backup brand',
    })
    expect(before.status).toBe(200)
    const mine = (await api.operator('GET', `/backup?customer=${ana.id}`)).body

    expect((await api.operator('PUT', '/settings', {
      ...((await api.operator('GET', '/settings')).body.settings),
      brandName: 'Shared current brand',
    })).status).toBe(200)
    expect((await api.operator('POST', `/backup?customer=${ana.id}`, mine)).status).toBe(200)
    expect((await ana.call('GET', '/state')).body.state.settings.brandName).toBe('Shared current brand')
  })

  it('reserves claim attachment quota when a claim is created', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const policy = (await buy(ana.call)).policy
    const batch = (start: number) => Array.from({ length: 10 }, (_, index) => {
      const id = index + start
      return {
      id: `file-${id}`,
      name: `file-${id}.jpg`,
      type: 'image/jpeg',
      size: 10 * 1024 * 1024,
      }
    })
    for (const [claimId, start] of [['claim-a', 0], ['claim-b', 10]]) {
      const input = claimOn(policy.policyNumber)
      input.id = claimId
      input.attachments = batch(start)
      expect((await ana.call('POST', '/claims', input)).status).toBe(201)
    }
    const third = claimOn(policy.policyNumber)
    third.id = 'claim-c'
    third.attachments = [{
      id: 'file-20',
      name: 'file-20.jpg',
      type: 'image/jpeg',
      size: 10 * 1024 * 1024,
    }]
    expect((await ana.call('POST', '/claims', third)).status).toBe(413)
  })
})

describe('Mid-term changes and payments', () => {
  it('rechecks an agreed effective date when a queued change executes', async () => {
    const savedStore = memoryStore()
    let blockNextSave = false
    let releaseSave!: () => void
    let markSaveStarted!: () => void
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve
    })
    const saveStarted = new Promise<void>((resolve) => {
      markSaveStarted = resolve
    })
    const store: StateStore = {
      load: () => savedStore.load(),
      async save(state) {
        if (blockNextSave) {
          blockNextSave = false
          markSaveStarted()
          await saveGate
        }
        await savedStore.save(state)
      },
    }
    clock = new Date('2026-03-01T23:59:30.000Z')
    const api = await start({ store })
    const { call } = await api.register('queued@example.com')
    const { policy } = await buy(call)
    const path = `/policies/${policy.policyNumber}/adjustments`
    const change = { sumInsured: 30000 }
    const previewResponse = await call('POST', `${path}/preview`, change)
    expect(previewResponse.status).toBe(200)
    const { preview } = previewResponse.body
    expect(preview.effectiveDate).toBe('2026-03-02T00:00:00.000Z')
    const settings = (await api.operator('GET', '/settings')).body.settings

    blockNextSave = true
    const settingsUpdate = api.operator('PUT', '/settings', {
      ...settings,
      brandName: 'Queue barrier',
    })
    await saveStarted
    const adjustment = call('POST', path, {
      id: 'queued-change',
      ...change,
      agreedPreview: preview,
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 20))
      clock = new Date('2026-03-02T00:01:00.000Z')
    } finally {
      releaseSave()
    }

    expect((await settingsUpdate).status).toBe(200)
    const refused = await adjustment
    expect(refused.status).toBe(422)
    expect(refused.body.errors[0]).toMatch(/preview no longer matches/i)
    const unchanged = (await call('GET', `/policies/${policy.policyNumber}`)).body.policy
    expect(unchanged.sumInsured).toBe(20000)
    expect(unchanged.endorsements).toBeUndefined()
  })

  it('previews a change without making it, then makes it', async () => {
    const api = await start()
    const { policy } = await buy((await api.register('ana@example.com')).call)
    const path = `/policies/${policy.policyNumber}/adjustments`
    clock = new Date('2026-06-01T09:30:00.000Z')
    const signedIn = await api.anyone('POST', '/session', { email: 'ana@example.com', password })
    const call = client(api.base, signedIn.body.token)
    const change = { sumInsured: 30000, additionalPeople: [{ fullName: 'Kit Okafor', dateOfBirth: '1992-02-02' }] }

    const { preview } = (await call('POST', `${path}/preview`, change)).body
    expect(preview.amount).toBeGreaterThan(0)
    expect(preview.effectiveDate).toBe('2026-06-02T00:00:00.000Z')
    expect((await call('GET', `/policies/${policy.policyNumber}`)).body.policy.sumInsured).toBe(20000)

    expect((await call('POST', path, { id: 'without-preview', ...change })).status).toBe(422)
    const changed = (
      await call('POST', path, { id: 'change-1', ...change, agreedPreview: preview })
    ).body.policy
    expect(changed.sumInsured).toBe(30000)
    expect(changed.endorsements).toHaveLength(1)
    expect(changed.endorsements[0]).toMatchObject({ id: 'change-1', adjustment: preview.adjustment })
    expect(changed.endorsements[0].chargedAmount).toBe(preview.amount)
    expect(
      (
        await call('POST', path, {
          id: 'change-2',
          ...change,
          agreedPreview: { ...preview, amount: preview.amount + 100 },
        })
      ).status,
    ).toBe(422)

    expect((await call('POST', path, { sumInsured: 1 })).status).toBe(422)
    expect((await call('POST', path, { sumInsured: '1' })).status).toBe(422)
    expect((await call('POST', path, {})).body.errors).toEqual(['Nothing has been changed yet.'])
  })

  it('takes monthly instalments and never keeps a card number', async () => {
    const api = await start()
    const { call } = await api.register('ana@example.com')
    const { quote } = (await call('POST', '/quotes', quoteRequest)).body
    const accept = (paymentMethod: object) =>
      call('POST', `/quotes/${quote.id}/accept`, { frequency: 'monthly', paymentMethod })
    expect((await accept({ type: 'card', lastFour: '4242424242424242' })).status).toBe(422)
    const { policy } = (await accept({ type: 'card', lastFour: '4242' })).body
    expect(policy.billing.instalments).toHaveLength(12)

    const path = `/policies/${policy.policyNumber}`
    const second = policy.billing.instalments[1].id
    const paid = (await call('POST', `${path}/payments`, { instalmentId: second })).body.policy
    expect(paid.billing.instalments[1].paidWith).toEqual({ type: 'card', lastFour: '4242' })
    expect((await call('POST', `${path}/payments`, { instalmentId: second })).status).toBe(409)
    const method = { type: 'bank_account', lastFour: '1234' }
    expect((await call('PUT', `${path}/payment-method`, method)).body.policy.paymentMethod).toEqual(method)
  })
})

describe('Notifications', () => {
  it('retains more than 500 live dismissals across server state reloads', async () => {
    const seeded = appReducer(emptyState, {
      type: 'quote/created',
      id: 'quote-0',
      input: { ...quoteRequest, productId: 'auto', existingPolicies: 0 },
      now: new Date(clock.getTime() - 28 * MS_PER_DAY).toISOString(),
    })
    const quotes = Array.from({ length: 501 }, (_, index) => ({
      ...seeded.quotes[0],
      id: `quote-${index}`,
      reference: `QT-AUTO-${String(index + 1).padStart(5, '0')}`,
    }))
    const store = memoryStore({ ...seeded, quotes })
    const api = await start({ store })
    const { notifications } = (await api.operator('GET', '/notifications')).body
    const ids = notifications.map((item: { id: string }) => item.id)
    expect(ids).toHaveLength(501)
    expect((await api.operator('POST', '/notifications/dismiss', { ids })).status).toBe(422)
    for (let index = 0; index < ids.length; index += 100) {
      expect((await api.operator('POST', '/notifications/dismiss', {
        ids: ids.slice(index, index + 100),
      })).status).toBe(204)
    }
    expect((await api.operator('GET', '/notifications')).body.notifications).toEqual([])
    const restored = readServerState({ ...store.saved })
    expect(restored?.dismissedNotifications).toHaveLength(501)
    const restarted = await start({ store: memoryStore(restored!) })
    expect((await restarted.operator('GET', '/notifications')).body.notifications).toEqual([])
  })

  it('round trips customer dismissals and operator backup without truncating IDs', async () => {
    const registration = memoryStore()
    const first = await start({ store: registration })
    const customer = await first.register('ana@example.com')
    const seeded = appReducer(emptyState, {
      type: 'quote/created',
      id: 'quote-0',
      input: { ...quoteRequest, productId: 'auto', existingPolicies: 0 },
      now: new Date(clock.getTime() - 28 * MS_PER_DAY).toISOString(),
    })
    const quotes = Array.from({ length: 605 }, (_, index) => ({
      ...seeded.quotes[0],
      id: `quote-${index}`,
      reference: `QT-AUTO-${String(index + 1).padStart(5, '0')}`,
    }))
    const store = memoryStore({
      ...registration.saved,
      quotes,
      customers: registration.saved.customers!.map((account) => ({
        ...account,
        quotes: quotes.map((quote, index) => ({
          ...quote,
          reference: `QT-AUTO-${String(index + 606).padStart(5, '0')}`,
        })),
      })),
    })
    const api = await start({ store })
    const customerCall = client(api.base, customer.token)
    const ids = quotes.map((quote) => `quote-expiring:${quote.id}`)
    for (let index = 0; index < ids.length; index += 100) {
      const batch = { ids: ids.slice(index, index + 100) }
      expect((await customerCall('POST', '/notifications/dismiss', batch)).status).toBe(204)
      expect((await api.operator('POST', '/notifications/dismiss', batch)).status).toBe(204)
    }
    expect((await customerCall('GET', '/state')).body.state.dismissedNotifications).toEqual(ids)
    const backup = (await api.operator('GET', '/backup')).body
    expect(backup.state.dismissedNotifications).toEqual(ids)
    expect((await api.operator('POST', '/backup', backup)).status).toBe(200)
    expect((await api.operator('GET', '/state')).body.state.dismissedNotifications).toEqual(ids)
    const restored = readServerState({ ...store.saved })!
    expect(restored.dismissedNotifications).toEqual(ids)
    expect(restored.customers?.[0].dismissedNotifications).toEqual(ids)
  })

  it('rejects unknown and other customers’ notifications without losing idempotent retries', async () => {
    const api = await start()
    const ana = await api.register('ana@example.com')
    const ben = await api.register('ben@example.com')
    await ana.call('POST', '/quotes', quoteRequest)
    await ben.call('POST', '/quotes', quoteRequest)
    clock = new Date(clock.getTime() + 25 * MS_PER_DAY)
    const anaSession = (await api.anyone('POST', '/session', { email: 'ana@example.com', password })).body
    const benSession = (await api.anyone('POST', '/session', { email: 'ben@example.com', password })).body
    const anaCall = client(api.base, anaSession.token)
    const benCall = client(api.base, benSession.token)
    const anaId = (await anaCall('GET', '/notifications')).body.notifications[0].id
    const benId = (await benCall('GET', '/notifications')).body.notifications[0].id
    expect((await anaCall('POST', '/notifications/dismiss', { ids: [anaId, benId] })).status).toBe(422)
    expect((await anaCall('GET', '/state')).body.state.dismissedNotifications).toEqual([])
    expect((await anaCall('POST', '/notifications/dismiss', { ids: ['unrelated'] })).status).toBe(422)
    expect((await anaCall('POST', '/notifications/dismiss', { ids: [anaId] })).status).toBe(204)
    clock = new Date(clock.getTime() + 10 * MS_PER_DAY)
    const retrySession = (await api.anyone('POST', '/session', { email: 'ana@example.com', password })).body
    const retryCall = client(api.base, retrySession.token)
    expect((await retryCall('POST', '/notifications/dismiss', { ids: [anaId] })).status).toBe(204)
    expect((await retryCall('GET', '/state')).body.state.dismissedNotifications).toEqual([anaId])
  })

  it('lists reminders until they are dismissed', async () => {
    const api = await start()
    const { call } = await api.register('ana@example.com')
    await call('POST', '/quotes', quoteRequest)
    clock = new Date(clock.getTime() + 25 * MS_PER_DAY)
    const { body } = await api.anyone('POST', '/session', { email: 'ana@example.com', password })
    const later = client(api.base, body.token)
    const { notifications } = (await later('GET', '/notifications')).body
    expect(notifications).toEqual([expect.objectContaining({ kind: 'quote-expiring' })])
    const ids = notifications.map((item: { id: string }) => item.id)
    expect((await later('POST', '/notifications/dismiss', { ids })).status).toBe(204)
    expect((await later('GET', '/notifications')).body.notifications).toEqual([])
  })

  it('emails each reminder once, to the account it belongs to, and retries failures', async () => {
    const sent: Mail[] = []
    let failing = true
    const api = await start({
      mailer: async (mail) => {
        if (failing) {
          throw new Error('mail service is down')
        }
        sent.push(mail)
      },
    })
    const { call } = await api.register('ana@example.com')
    await call('POST', '/quotes', quoteRequest)
    clock = new Date(clock.getTime() + 25 * MS_PER_DAY)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await api.sendReminders()
    error.mockRestore()
    expect(sent).toEqual([])
    failing = false
    await api.sendReminders()
    await api.sendReminders()
    expect(sent).toEqual([
      { to: 'ana@example.com', subject: 'Advantage: A saved quote is about to expire', text: expect.any(String) },
    ])
  })
})

describe('Files on disk', () => {
  it('only treats an existing evidence destination as a duplicate', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'advantage-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const evidence = fileEvidenceStore(directory)

    expect(await evidence.exists('missing')).toBe(false)
    expect(await evidence.add('photo', photo)).toBe(true)
    expect(await evidence.exists('photo')).toBe(true)
    expect(await evidence.add('photo', new Uint8Array([9, 9, 9, 9]))).toBe(false)
    expect([...(await evidence.read('photo'))!]).toEqual([...photo])
  })

  it('keeps accounts and evidence between restarts, readable by the owner only', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'advantage-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, 'data.json')
    const files = join(directory, 'evidence')
    const options = () => ({ store: fileStore(path), evidence: fileEvidenceStore(files) })
    const first = await start(options())
    const { call, token } = await first.register('ana@example.com')
    const { policy } = await buy(call)
    await call('POST', '/claims', claimOn(policy.policyNumber))
    await call('PUT', '/claims/claim-1/evidence/photo-1', photo)

    const second = client((await start(options())).base, token)
    expect((await second('GET', '/policies')).body.policies).toHaveLength(1)
    expect([...(await second('GET', '/claims/claim-1/evidence/photo-1')).body]).toEqual([...photo])
    expect((await second('PUT', '/claims/claim-1/evidence/photo-1', photo)).status).toBe(204)

    const [name, ...others] = await readdir(files)
    expect(others).toEqual([])
    expect(name).toMatch(/^[0-9a-f]{64}$/)
    expect((await stat(join(files, name))).mode & 0o777).toBe(0o600)

    // A customer that cannot be read must not be dropped by the next save.
    const damaged = JSON.parse(await readFile(path, 'utf8'))
    delete damaged.customers[0].passwordHash
    await writeFile(path, JSON.stringify(damaged))
    await expect(fileStore(path).load()).rejects.toThrow(/cannot be read/)

    const wrongCustomers = JSON.parse(await readFile(path, 'utf8'))
    wrongCustomers.customers = {}
    await writeFile(path, JSON.stringify(wrongCustomers))
    await expect(fileStore(path).load()).rejects.toThrow(/cannot be read/)

    const omittedCustomers = JSON.parse(await readFile(path, 'utf8'))
    delete omittedCustomers.customers
    await writeFile(path, JSON.stringify(omittedCustomers))
    expect((await fileStore(path).load()).customers).toEqual([])
  })
})
