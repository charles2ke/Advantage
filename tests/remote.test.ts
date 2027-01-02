// @vitest-environment node
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApiServer } from '../server/app'
import { memoryStore } from '../server/store'
import type { AppAction } from '../src/state/appReducer'
import {
  changePassword,
  downloadEvidence,
  fetchState,
  loadSession,
  previewPolicyAdjustment,
  previewPolicyCancellation,
  register,
  RemoteError,
  requestForAction,
  sendAction,
  serverUrlProblem,
  SESSION_KEY,
  signIn,
  signOut,
  storeSession,
  uploadEvidence,
  type RemoteSession,
} from '../src/state/remote'

const password = 'correct horse battery'
const now = '2026-03-01T09:30:00.000Z'
let url = ''
let close: () => Promise<void>
let clock: Date

beforeEach(async () => {
  clock = new Date(now)
  const { server } = await createApiServer({
    apiToken: 'operator-'.padEnd(48, 'x'),
    store: memoryStore(),
    now: () => clock,
    allowRegistration: true,
    loginLimit: { windowMs: 60_000, max: 100 },
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  close = () => new Promise<void>((resolve) => server.close(() => resolve()))
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await close()
})

/** Makes changes on the server the way the app does, one after another. */
async function send(session: RemoteSession, ...actions: AppAction[]) {
  for (const action of actions) {
    const { policies } = await fetchState(session)
    const numbered = (id: string) => policies.find((policy) => policy.id === id)!.policyNumber
    await sendAction(session, requestForAction(action, numbered)!)
  }
}

it('allows an evidence download past the ordinary timeout and aborts at the transfer timeout', async () => {
  vi.useFakeTimers()
  let signal!: AbortSignal
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
    signal = init.signal as AbortSignal
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  }))
  try {
    const download = downloadEvidence({
      url, token: 'session', name: 'Alex', email: 'alex@example.com',
      expiresAt: '2027-01-01T00:00:00.000Z',
    }, 'claim-1', { id: 'file-1', name: 'photo.png', type: 'image/png', size: 4 })
    const rejected = expect(download).rejects.toMatchObject({ status: 0 })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(44_999)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal.aborted).toBe(true)
    await rejected
  } finally {
    vi.useRealTimers()
  }
})

const buy: AppAction[] = [
  {
    type: 'quote/created',
    id: 'q1',
    now,
    input: {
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
      existingPolicies: 0,
    },
  },
  {
    type: 'quote/accepted',
    id: 'p1',
    quoteId: 'q1',
    now,
    frequency: 'monthly',
    paymentMethod: { type: 'card', lastFour: '4242' },
  },
]

describe('connection to an API server', () => {
  it('requires the complete agreed adjustment preview to still match', async () => {
    const ana = await register(url, { name: 'Ana', email: 'ana@example.com', password })
    await send(ana, ...buy)
    const [{ policyNumber }] = (await fetchState(ana)).policies
    const preview = await previewPolicyAdjustment(ana, policyNumber, { excess: 1000 })
    expect(Number.isFinite(preview.amount)).toBe(true)
    const stalePreview = { ...preview, effectiveDate: '2026-03-03T00:00:00.000Z' }
    expect(stalePreview.amount).toBe(preview.amount)

    const numbered = (id: string) => id === 'p1' ? policyNumber : id
    await expect(
      sendAction(
        ana,
        requestForAction(
          {
            type: 'policy/adjusted',
            id: 'stale-change',
            policyId: 'p1',
            change: { excess: 1000 },
            now,
            agreedPreview: stalePreview,
          },
          numbered,
        )!,
      ),
    ).rejects.toMatchObject({ status: 422 })

    await sendAction(
      ana,
      requestForAction(
        {
          type: 'policy/adjusted',
          id: 'agreed-change',
          policyId: 'p1',
          change: { excess: 1000 },
          now,
          agreedPreview: preview,
        },
        numbered,
      )!,
    )
    const changed = (await fetchState(ana)).policies[0]
    expect(changed.excess).toBe(1000)
    expect(changed.endorsements![0].chargedAmount).toBe(preview.amount)

    await expect(
      sendAction(
        ana,
        requestForAction(
          {
            type: 'policy/adjusted',
            id: 'wrong-agreement',
            policyId: 'p1',
            change: { excess: 500 },
            now,
            agreedPreview: preview,
          },
          numbered,
        )!,
      ),
    ).rejects.toMatchObject({ status: 422 })
  })

  it('carries every change a customer makes, for that customer only', async () => {
    const ana = await register(`${url}/`, { name: 'Ana', email: 'ana@example.com', password })
    const ben = await register(url, { name: 'Ben', email: 'ben@example.com', password })
    expect(ana).toMatchObject({ url, name: 'Ana', email: 'ana@example.com' })

    await send(ana, ...buy)
    const [{ id: policyId, policyNumber }] = (await fetchState(ana)).policies
    const { id: instalmentId } = (await fetchState(ana)).policies[0].billing!.instalments[1]
    const agreedPreview = await previewPolicyAdjustment(ana, policyNumber, { excess: 1000 })
    await send(
      ana,
      { type: 'payment/made', policyId: 'p1', instalmentId, now },
      {
        type: 'policy/adjusted',
        id: 'e1',
        policyId,
        change: { excess: 1000 },
        now,
        agreedPreview,
      },
      {
        type: 'policy/payment-method-set',
        policyId: 'p1',
        method: { type: 'bank_account', lastFour: '1234' },
      },
    )
    const state = await fetchState(ana)
    expect(state.policies[0]).toMatchObject({
      id: 'p1',
      excess: 1000,
      paymentMethod: { type: 'bank_account', lastFour: '1234' },
      endorsements: [{ id: 'e1' }],
    })
    expect(state.policies[0].billing!.instalments[1].paidAt).toBe(now)

    const others = await fetchState(ben)
    expect([others.quotes, others.policies, others.claims]).toEqual([[], [], []])

    const cancellation = await previewPolicyCancellation(ana, state.policies[0].policyNumber)
    await send(ana, {
      type: 'policy/cancelled',
      policyId: 'p1',
      now,
      agreedBalance: cancellation.balance,
    })
    expect((await fetchState(ana)).policies[0].status).toBe('cancelled')

    await send(ana, { ...buy[0], id: 'q2' } as AppAction)
    clock = new Date(new Date(now).getTime() + 25 * 24 * 60 * 60 * 1000)
    const later = await signIn(url, 'ana@example.com', password)
    const response = await fetch(`${url}/api/notifications`, {
      headers: { Authorization: ['Bearer', later.token].join(' ') },
    })
    expect(response.status).toBe(200)
    const { notifications } = await response.json()
    const notification = notifications.find((item: { id: string }) => item.id === 'quote-expiring:q2')
    expect(notification).toBeDefined()
    await send(later, { type: 'notifications/dismissed', ids: [notification.id] })
    expect((await fetchState(later)).dismissedNotifications).toContain(notification.id)
  })

  it('stores evidence, returns it to its owner and says null for a missing file', async () => {
    const ana = await register(url, { name: 'Ana', email: 'ana@example.com', password })
    const ben = await register(url, { name: 'Ben', email: 'ben@example.com', password })
    const attachment = { id: 'photo-1', name: 'bumper.png', type: 'image/png', size: 4 }
    const [{ policyNumber }] = await send(ana, ...buy).then(async () => (await fetchState(ana)).policies)
    await send(ana, {
      type: 'claim/created',
      id: 'c1',
      now,
      input: {
        policyNumber,
        incidentDate: '2026-03-01',
        description: 'The rear bumper was hit in a car park.',
        amountClaimed: 900,
        attachments: [attachment],
      },
    })
    expect(await downloadEvidence(ana, 'c1', attachment)).toBeNull()

    const file = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' })
    await uploadEvidence(ana, 'c1', 'photo-1', file)
    // Sending it again after a lost answer is not an error.
    await uploadEvidence(ana, 'c1', 'photo-1', file)
    await expect(uploadEvidence(
      ana,
      'c1',
      'photo-1',
      new Blob([new Uint8Array([9, 9, 9, 9])], { type: 'image/png' }),
    )).rejects.toMatchObject({ status: 409 })
    const read = await downloadEvidence(ana, 'c1', attachment)
    expect(new Uint8Array(await read!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
    expect(await downloadEvidence(ben, 'c1', attachment)).toBeNull()
  })

  it('signs in, changes the password and signs out', async () => {
    const first = await register(url, { name: 'Ana', email: 'ana@example.com', password })
    await changePassword(first, password, 'another long password')
    await expect(signIn(url, 'ana@example.com', password)).rejects.toMatchObject({ status: 401 })
    const second = await signIn(url, 'ana@example.com', 'another long password')
    await signOut(second)
    await expect(fetchState(second)).rejects.toMatchObject({ status: 401 })
  })

  it('explains a refusal, an unreachable server and an answer from something else', async () => {
    await expect(
      register(url, { name: 'Ana', email: 'ana@example.com', password: 'short' }),
    ).rejects.toThrow(/12 characters/)
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('failed')))
    await expect(signIn(url, 'a@example.com', password)).rejects.toEqual(
      expect.objectContaining({ status: 0, message: expect.stringMatching(/could not be reached/) }),
    )
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('<html></html>')))
    await expect(signIn(url, 'a@example.com', password)).rejects.toBeInstanceOf(RemoteError)
  })

  it('has no request for what only an operator may do', () => {
    expect(requestForAction({ type: 'data/reset' }, String)).toBeUndefined()
  })

  it('refuses addresses that would send a password unprotected', () => {
    expect(serverUrlProblem('https://api.example.com')).toBeUndefined()
    expect(serverUrlProblem('http://127.0.0.1:8787')).toBeUndefined()
    expect(serverUrlProblem('http://api.example.com')).toMatch(/https/)
    expect(serverUrlProblem('')).toMatch(/https/)
  })

  it('keeps a session for the tab until it expires, and ignores a damaged one', () => {
    const kept = new Map<string, string>()
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => kept.set(key, value),
        removeItem: (key: string) => kept.delete(key),
      },
    })
    const session = {
      url,
      token: 'example',
      expiresAt: '2026-03-01T21:30:00.000Z',
      name: 'Ana',
      email: 'ana@example.com',
    }
    storeSession(session)
    expect(loadSession(new Date(now))).toEqual(session)
    expect(loadSession(new Date('2026-03-02T00:00:00.000Z'))).toBeNull()
    storeSession({ ...session, url: 'http://api.example.com' })
    expect(loadSession(new Date(now))).toBeNull()
    kept.set(SESSION_KEY, '{')
    expect(loadSession(new Date(now))).toBeNull()
    storeSession(null)
    expect(kept.size).toBe(0)
  })
})
