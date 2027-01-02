import { describe, expect, it, vi } from 'vitest'
import { appReducer, type AppAction } from '../src/state/appReducer'
import {
  emptyState,
  loadState,
  requestPersistentStorage,
  saveState,
  STORAGE_KEY,
  UNREADABLE_STORAGE_KEY,
  type AppState,
} from '../src/state/storage'
import type { QuoteInput } from '../src/domain/types'
import { notificationsOn } from '../src/domain/notifications'
import { getMarket } from '../src/domain/markets'
import { previewAdjustment } from '../src/domain/adjustments'
import { cancellationBalance, previewRenewal } from '../src/domain/policies'
import { activeNotifications } from '../src/state/selectors'

const now = '2026-01-01T00:00:00.000Z'

const quoteInput: QuoteInput = {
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
  existingPolicies: 0,
}

function run(actions: AppAction[], from: AppState = emptyState) {
  return actions.reduce(appReducer, from)
}

const issued: AppAction[] = [
  { type: 'quote/created', id: 'q1', input: quoteInput, now },
  { type: 'quote/accepted', id: 'p1', quoteId: 'q1', now },
]

function claimFor(id: string, amountClaimed: number): AppAction {
  return {
    type: 'claim/created',
    id,
    input: {
      policyNumber: 'ADV-TRAVEL-000001',
      incidentDate: '2026-02-10',
      description: 'Suitcase did not arrive at the destination airport.',
      amountClaimed,
    },
    now: '2026-02-11T00:00:00.000Z',
  }
}

function advance(status: 'in_review' | 'approved' | 'settled'): AppAction {
  return { type: 'claim/advanced', claimId: 'c1', status, note: 'Next step.', now: '2026-02-12T00:00:00.000Z' }
}

describe('appReducer', () => {
  it('stores a new quote and advances the quote sequence', () => {
    const state = run([{ type: 'quote/created', id: 'q1', input: quoteInput, now }])

    expect(state.quotes).toHaveLength(1)
    expect(state.quotes[0].reference).toBe('QT-TRAVEL-00001')
    expect(state.sequences.quote).toBe(1)
  })

  it('issues a policy when a quote is accepted', () => {
    const state = run([
      { type: 'quote/created', id: 'q1', input: quoteInput, now },
      { type: 'quote/accepted', id: 'p1', quoteId: 'q1', now },
    ])

    expect(state.policies).toHaveLength(1)
    expect(state.policies[0].policyNumber).toBe('ADV-TRAVEL-000001')
    expect(state.policies[0].quoteReference).toBe('QT-TRAVEL-00001')
  })

  it('does not issue a second policy for the same quote', () => {
    const state = run([
      { type: 'quote/created', id: 'q1', input: quoteInput, now },
      { type: 'quote/accepted', id: 'p1', quoteId: 'q1', now },
      { type: 'quote/accepted', id: 'p2', quoteId: 'q1', now },
    ])

    expect(state.policies).toHaveLength(1)
  })

  it('ignores acceptance of an unknown quote', () => {
    const state = run([{ type: 'quote/accepted', id: 'p1', quoteId: 'missing', now }])
    expect(state.policies).toHaveLength(0)
  })

  it('does not issue a policy from an expired quote or a product taken off sale', () => {
    const quoted = run([{ type: 'quote/created', id: 'q1', input: quoteInput, now }])
    const offSale = run([
      {
        type: 'settings/updated',
        settings: {
          ...quoted.settings,
          enabledProducts: quoted.settings.enabledProducts.filter((id) => id !== 'travel'),
        },
      },
    ], quoted)
    const accept = (when: string): AppAction => ({
      type: 'quote/accepted',
      id: 'p1',
      quoteId: 'q1',
      now: when,
    })

    expect(appReducer(quoted, accept('2026-02-01T00:00:00.000Z'))).toBe(quoted)
    expect(appReducer(offSale, accept(now))).toBe(offSale)
  })

  it('discards a saved quote but keeps the quote behind a policy', () => {
    const state = run([
      { type: 'quote/created', id: 'q2', input: quoteInput, now },
      ...issued,
      { type: 'quote/discarded', quoteId: 'q1' },
      { type: 'quote/discarded', quoteId: 'q2' },
    ])

    expect(state.quotes.map((quote) => quote.id)).toEqual(['q1'])
  })

  it('cancels a policy, recording the date and the refund', () => {
    const state = run([...issued, { type: 'policy/cancelled', policyId: 'p1', now }])

    expect(state.policies[0]).toMatchObject({
      status: 'cancelled',
      cancelledAt: now,
      refund: state.policies[0].premium.total,
    })
  })

  it('rejects a local cancellation balance made stale by a claim in another tab', () => {
    const beforeClaim = run(issued)
    const previewedAt = '2026-02-11T00:00:00.000Z'
    const agreedBalance = cancellationBalance(
      beforeClaim.policies[0],
      new Date(previewedAt),
      beforeClaim.claims,
    )
    const changedElsewhere = appReducer(beforeClaim, claimFor('c1', 1200))
    const cancelledAt = '2026-02-12T00:00:00.000Z'
    const staleCancellation: AppAction = {
      type: 'policy/cancelled',
      policyId: 'p1',
      now: cancelledAt,
      agreedBalance,
    }

    expect(appReducer(changedElsewhere, staleCancellation)).toBe(changedElsewhere)

    const freshBalance = cancellationBalance(
      changedElsewhere.policies[0],
      new Date(cancelledAt),
      changedElsewhere.claims,
    )
    const cancelled = appReducer(changedElsewhere, {
      ...staleCancellation,
      agreedBalance: freshBalance,
    })
    expect(cancelled.policies[0].status).toBe('cancelled')
  })

  it('renews a policy at the price worked out with the current settings', () => {
    const state = run(issued)
    const renewed = run([
      { type: 'settings/updated', settings: { ...state.settings, taxRate: 0.2 } },
      { type: 'policy/renewed', policyId: 'p1', now: '2026-12-20T00:00:00.000Z' },
    ], state).policies[0]

    expect(renewed.startDate).toBe(state.policies[0].endDate)
    expect(renewed.premium.tax).toBeGreaterThan(state.policies[0].premium.tax)
  })

  it('does not renew a policy before renewal opens', () => {
    const state = run(issued)
    expect(
      appReducer(state, { type: 'policy/renewed', policyId: 'p1', now: '2026-06-01T00:00:00.000Z' }),
    ).toBe(state)
  })

  it('rejects a renewal preview priced before another local settings change', () => {
    const state = run(issued)
    const now = new Date('2026-12-20T00:00:00.000Z')
    const agreedPremium = previewRenewal(state.policies[0], {
      on: now,
      settings: state.settings,
      existingPolicies: 0,
    })
    const changedElsewhere = appReducer(state, {
      type: 'settings/updated',
      settings: { ...state.settings, taxRate: 0.2 },
    })
    const action: AppAction = {
      type: 'policy/renewed',
      policyId: 'p1',
      now: now.toISOString(),
      agreedPremium,
    }

    expect(appReducer(changedElsewhere, action)).toBe(changedElsewhere)

    const currentPreview = previewRenewal(changedElsewhere.policies[0], {
      on: now,
      settings: changedElsewhere.settings,
      existingPolicies: 0,
    })
    const renewed = appReducer(changedElsewhere, {
      ...action,
      agreedPremium: currentPreview,
    })
    expect(renewed.policies[0].premium).toEqual(currentPreview.premium)
  })

  it('records a claim against an existing policy and moves it through its lifecycle', () => {
    const state = run([
      { type: 'quote/created', id: 'q1', input: quoteInput, now },
      { type: 'quote/accepted', id: 'p1', quoteId: 'q1', now },
      {
        type: 'claim/created',
        id: 'c1',
        input: {
          policyNumber: 'ADV-TRAVEL-000001',
          incidentDate: '2026-02-10',
          description: 'Suitcase did not arrive at the destination airport.',
          amountClaimed: 800,
        },
        now: '2026-02-11T00:00:00.000Z',
      },
      {
        type: 'claim/advanced',
        claimId: 'c1',
        status: 'in_review',
        note: 'Handler assigned.',
        now: '2026-02-12T00:00:00.000Z',
      },
    ])

    expect(state.claims).toHaveLength(1)
    expect(state.claims[0].reference).toBe('CLM-000001')
    expect(state.claims[0].status).toBe('in_review')
  })

  it('refuses a claim for more than is left of the sum insured', () => {
    const state = run([...issued, claimFor('c1', 3000), claimFor('c2', 3000)])

    expect(state.claims.map((claim) => claim.id)).toEqual(['c1'])
    expect(state.sequences.claim).toBe(1)
  })

  it('ignores a claim step that is not allowed', () => {
    const state = run([...issued, claimFor('c1', 800)])
    expect(appReducer(state, advance('settled'))).toBe(state)
  })

  it('records the amount paid when a claim is settled', () => {
    const state = run([
      ...issued,
      claimFor('c1', 800),
      advance('in_review'),
      advance('approved'),
      advance('settled'),
    ])

    // £800 claimed less the £75 excess.
    expect(state.claims[0]).toMatchObject({ status: 'settled', settledAmount: 725 })
  })

  it('ignores a claim for an unknown policy', () => {
    const state = run([
      {
        type: 'claim/created',
        id: 'c1',
        input: {
          policyNumber: 'ADV-TRAVEL-999999',
          incidentDate: '2026-02-10',
          description: 'Suitcase did not arrive at the destination airport.',
          amountClaimed: 800,
        },
        now,
      },
    ])

    expect(state.claims).toHaveLength(0)
  })

  it('changes a policy part way through, and refuses a change that is not valid', () => {
    const before = run(issued)
    const change = (excess: number): AppAction => ({
      type: 'policy/adjusted',
      id: 'e1',
      policyId: 'p1',
      change: { excess },
      now: '2026-02-01T00:00:00.000Z',
    })
    const after = appReducer(before, change(150))

    expect(after.policies[0].excess).toBe(150)
    expect(after.policies[0].endorsements).toHaveLength(1)
    expect(after.policies[0].endorsements?.[0]).toMatchObject({ id: 'e1', previousTerms: { excess: 75 } })
    expect(appReducer(before, change(1))).toBe(before)
    expect(appReducer(before, change(75))).toBe(before)
  })

  it('rejects an adjustment preview priced before another local settings change', () => {
    const state = run(issued)
    const now = new Date('2026-02-01T00:00:00.000Z')
    const change = { excess: 150 }
    const locale = getMarket(state.settings.market).locale
    const agreedPreview = previewAdjustment(state.policies[0], change, {
      now,
      settings: state.settings,
      claims: state.claims,
      existingPolicies: 0,
      locale,
    })
    const changedElsewhere = appReducer(state, {
      type: 'settings/updated',
      settings: { ...state.settings, taxRate: 0.2 },
    })
    const action: AppAction = {
      type: 'policy/adjusted',
      id: 'e1',
      policyId: 'p1',
      change,
      now: now.toISOString(),
      agreedPreview,
    }

    expect(appReducer(changedElsewhere, action)).toBe(changedElsewhere)

    const currentPreview = previewAdjustment(changedElsewhere.policies[0], change, {
      now,
      settings: changedElsewhere.settings,
      claims: changedElsewhere.claims,
      existingPolicies: 0,
      locale: getMarket(changedElsewhere.settings.market).locale,
    })
    const adjusted = appReducer(changedElsewhere, {
      ...action,
      agreedPreview: currentPreview,
    })
    expect(adjusted.policies[0].endorsements?.[0].chargedAmount).toBe(currentPreview.amount)
  })

  it('records a payment once and keeps the payment method', () => {
    const monthly = run([
      issued[0],
      { type: 'quote/accepted', id: 'p1', quoteId: 'q1', now, frequency: 'monthly' },
      { type: 'policy/payment-method-set', policyId: 'p1', method: { type: 'card', lastFour: '4242' } },
    ])
    const second = monthly.policies[0].billing!.instalments[1]
    expect(second.paidAt).toBeUndefined()
    const pay: AppAction = { type: 'payment/made', policyId: 'p1', instalmentId: second.id, now }
    const paid = appReducer(monthly, pay)

    expect(paid.policies[0].billing!.instalments[1]).toMatchObject({
      paidAt: now,
      paidWith: { type: 'card', lastFour: '4242' },
    })
    expect(appReducer(paid, pay)).toBe(paid)
    expect(
      appReducer(monthly, {
        type: 'policy/payment-method-set',
        policyId: 'p1',
        method: { type: 'card', lastFour: '4242424242424242' },
      }),
    ).toBe(monthly)
  })

  it('remembers dismissed notifications', () => {
    const dismiss: AppAction = { type: 'notifications/dismissed', ids: ['a', 'b'] }
    const once = run([dismiss])
    expect(once.dismissedNotifications).toEqual(expect.arrayContaining(['a', 'b']))
    expect(appReducer(once, dismiss).dismissedNotifications).toHaveLength(2)
  })

  it('adds new dismissal IDs even when older persisted IDs contain duplicates', () => {
    const state = { ...emptyState, dismissedNotifications: ['a', 'a'] }
    const next = appReducer(state, { type: 'notifications/dismissed', ids: ['b', 'b'] })
    expect(next.dismissedNotifications).toEqual(['a', 'b'])
  })

  it('retains indefinitely live claim and missed-payment dismissals past 500 and storage reload', () => {
    const initial = run([...issued, claimFor('c1', 300), advance('in_review')])
    const policy = initial.policies[0]
    const state = {
      ...initial,
      policies: [{
        ...policy,
        billing: {
          frequency: 'monthly' as const,
          instalments: Array.from({ length: 501 }, (_, index) => ({
            id: `instalment-${index}`,
            description: 'Unpaid premium',
            dueDate: now,
            amount: 10,
          })),
        },
      }],
    }
    const on = new Date('2028-01-01T00:00:00.000Z')
    const notifications = notificationsOn(state, on)
    const claim = notifications.find((item) => item.kind === 'claim-updated')!
    const payments = notifications.filter((item) => item.kind === 'payment-missed')
    expect(payments).toHaveLength(501)
    let dismissed = appReducer(state, { type: 'notifications/dismissed', ids: [claim.id] })
    for (let index = 0; index < payments.length; index += 100) {
      dismissed = appReducer(dismissed, {
        type: 'notifications/dismissed',
        ids: payments.slice(index, index + 100).map((item) => item.id),
      })
    }
    expect(dismissed.dismissedNotifications).toHaveLength(502)
    expect(saveState(dismissed, localStorage)).toBe(true)
    const restored = loadState(localStorage)
    expect(activeNotifications(restored, on)).toEqual([])
    expect(activeNotifications(restored, new Date('2038-01-01T00:00:00.000Z'))).toEqual([])
  })

  it('clears everything on reset', () => {
    const state = run([
      { type: 'quote/created', id: 'q1', input: quoteInput, now },
      { type: 'state/reset' },
    ])

    expect(state).toEqual(emptyState)
  })
})

describe('persistence', () => {
  it('round trips through storage', () => {
    const state = run([{ type: 'quote/created', id: 'q1', input: quoteInput, now }])
    saveState(state, localStorage)

    expect(loadState(localStorage)).toEqual(state)
  })

  it('round trips earlier periods, changes, payments and dismissed notifications', () => {
    const storage = window.localStorage
    const state = run([
      {
        ...issued[0],
        input: { ...quoteInput, additionalPeople: [{ fullName: 'Jo Lee', dateOfBirth: '1991-02-03' }] },
      } as AppAction,
      {
        type: 'quote/accepted',
        id: 'p1',
        quoteId: 'q1',
        now,
        frequency: 'monthly',
        paymentMethod: { type: 'bank_account', lastFour: '1234' },
      },
      { type: 'policy/adjusted', id: 'e1', policyId: 'p1', change: { excess: 150 }, now: '2026-02-01T00:00:00.000Z' },
      { type: 'policy/renewed', policyId: 'p1', now: '2026-12-20T00:00:00.000Z' },
      { type: 'notifications/dismissed', ids: ['a'] },
    ])
    expect(state.policies[0].previousPeriods).toHaveLength(1)
    expect(state.policies[0].additionalPeople).toHaveLength(1)
    saveState(state, storage)
    expect(loadState(storage)).toEqual(state)
  })

  it('accepts legacy endorsements without charged amounts and rejects malformed ones', () => {
    const state = run([
      ...issued,
      {
        type: 'policy/adjusted',
        id: 'e1',
        policyId: 'p1',
        change: { excess: 150 },
        now: '2026-02-01T00:00:00.000Z',
      },
    ])
    const stored = state.policies[0]
    const legacyEndorsement = { ...stored.endorsements![0] }
    delete legacyEndorsement.chargedAmount
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...state, policies: [{ ...stored, endorsements: [legacyEndorsement] }] }),
    )
    expect(loadState(localStorage).policies).toHaveLength(1)

    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ...state,
        policies: [
          {
            ...stored,
            endorsements: [{ ...stored.endorsements![0], chargedAmount: 'not an amount' }],
          },
        ],
      }),
    )
    expect(loadState(localStorage).policies).toHaveLength(0)
  })

  it('keeps the attachments on a claim and drops claims with invalid ones', () => {
    const attachments = [{ name: 'receipt.pdf', type: 'application/pdf', size: 5120 }]
    const withClaim = run([
      ...issued,
      {
        type: 'claim/created',
        id: 'c1',
        input: {
          policyNumber: 'ADV-TRAVEL-000001',
          incidentDate: '2026-02-10',
          description: 'Suitcase did not arrive at the destination airport.',
          amountClaimed: 400,
          attachments,
        },
        now: '2026-02-11T00:00:00.000Z',
      },
    ])
    saveState(withClaim, localStorage)

    expect(loadState(localStorage).claims[0].attachments).toEqual(attachments)

    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ...withClaim,
        claims: [{ ...withClaim.claims[0], attachments: [{ name: 'receipt.pdf', size: -1 }] }],
      }),
    )

    expect(loadState(localStorage).claims).toEqual([])
  })

  it('falls back to an empty state when the stored data is corrupt', () => {
    localStorage.setItem(STORAGE_KEY, 'not json')
    expect(loadState(localStorage)).toEqual(emptyState)
  })

  it('keeps unreadable data aside so saving again does not destroy it', () => {
    localStorage.setItem(STORAGE_KEY, '{"quotes": [')
    expect(loadState(localStorage)).toEqual(emptyState)
    saveState(run(issued), localStorage)

    expect(localStorage.getItem(UNREADABLE_STORAGE_KEY)).toBe('{"quotes": [')

    // The first unreadable copy is kept rather than replaced by a later one.
    localStorage.setItem(STORAGE_KEY, 'null')
    expect(loadState(localStorage)).toEqual(emptyState)
    expect(localStorage.getItem(UNREADABLE_STORAGE_KEY)).toBe('{"quotes": [')
  })

  it('does not overwrite unreadable data when its recovery copy cannot be kept', () => {
    localStorage.setItem(STORAGE_KEY, '{"quotes": [')
    const originalSetItem = Storage.prototype.setItem
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation((key, value) => {
      if (key === UNREADABLE_STORAGE_KEY) throw new DOMException('Full', 'QuotaExceededError')
      return originalSetItem.call(localStorage, key, value)
    })
    try {
      expect(loadState(localStorage)).toEqual(emptyState)
      expect(saveState(run(issued), localStorage)).toBe(false)
      expect(localStorage.getItem(STORAGE_KEY)).toBe('{"quotes": [')
    } finally {
      setItem.mockRestore()
    }
    expect(saveState(run(issued), localStorage)).toBe(true)
    expect(localStorage.getItem(UNREADABLE_STORAGE_KEY)).toBe('{"quotes": [')
  })

  it('does not replace a different unreadable original when a recovery copy already exists', () => {
    localStorage.setItem(UNREADABLE_STORAGE_KEY, 'first damaged record')
    localStorage.setItem(STORAGE_KEY, 'second damaged record')
    expect(loadState(localStorage)).toEqual(emptyState)
    expect(saveState(run(issued), localStorage)).toBe(false)
    expect(localStorage.getItem(STORAGE_KEY)).toBe('second damaged record')
    expect(localStorage.getItem(UNREADABLE_STORAGE_KEY)).toBe('first damaged record')
  })

  it('reports whether the state was saved', () => {
    const state = run(issued)
    const full = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      },
    } as unknown as Storage

    expect(saveState(state, localStorage)).toBe(true)
    expect(saveState(state, localStorage)).toBe(true)
    expect(saveState(state, full)).toBe(false)
  })

  it('drops invalid persisted items and repairs the sequences', () => {
    const state = run([{ type: 'quote/created', id: 'q1', input: quoteInput, now }])
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ...state,
        quotes: [state.quotes[0], 'not a quote'],
        policies: [42],
        claims: [null],
        sequences: { quote: Number.NaN, policy: 1, claim: Number.MAX_SAFE_INTEGER + 1 },
      }),
    )

    expect(loadState(localStorage)).toEqual({
      settings: state.settings,
      quotes: state.quotes,
      policies: [],
      claims: [],
      // The stored quote counter is invalid, so it restarts after the quote already issued.
      sequences: { quote: 1, policy: 1, claim: 0 },
      dismissedNotifications: [],
    })
  })

  it('never hands out a reference that is already in use', () => {
    const state = run([...issued, claimFor('c1', 800)])
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...state, sequences: { quote: 0, policy: 0, claim: 0 } }),
    )

    const next = run(
      [
        { type: 'quote/created', id: 'q2', input: quoteInput, now },
        { type: 'quote/accepted', id: 'p2', quoteId: 'q2', now },
        claimFor('c2', 800),
      ],
      loadState(localStorage),
    )

    expect(next.quotes[0].reference).toBe('QT-TRAVEL-00002')
    expect(next.policies[0].policyNumber).toBe('ADV-TRAVEL-000002')
    expect(next.claims[0].reference).toBe('CLM-000002')
  })

  it('fills in the risk answers of a policy saved by an earlier version', () => {
    const state = run(issued)
    const legacy: Record<string, unknown> = { ...state.policies[0] }
    delete legacy.riskAnswers

    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...state, policies: [legacy] }))
    expect(loadState(localStorage).policies[0].riskAnswers).toEqual(quoteInput.riskAnswers)

    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...state, quotes: [], policies: [legacy] }))
    expect(loadState(localStorage).policies[0].riskAnswers).toEqual({})
  })

  it('does not write to storage when nothing has changed', () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: vi.fn((key: string, value: string) => {
        values.set(key, value)
      }),
    } as unknown as Storage
    const state = run(issued)

    saveState(state, storage)
    saveState(state, storage)

    expect(storage.setItem).toHaveBeenCalledTimes(1)
  })

  it('falls back to an empty state when storage is unavailable', () => {
    expect(loadState(undefined)).toEqual(emptyState)
  })
})

describe('persistent storage', () => {
  it('asks the browser to keep the data when it is not already kept', async () => {
    const persist = vi.fn(async () => true)
    const manager = { persisted: async () => false, persist } as unknown as StorageManager

    await expect(requestPersistentStorage(manager)).resolves.toBe(true)
    expect(persist).toHaveBeenCalledTimes(1)
  })

  it('does not ask again once the data is kept', async () => {
    const persist = vi.fn(async () => true)
    const manager = { persisted: async () => true, persist } as unknown as StorageManager

    await expect(requestPersistentStorage(manager)).resolves.toBe(true)
    expect(persist).not.toHaveBeenCalled()
  })

  it('carries on when the browser cannot or will not keep the data', async () => {
    const refused = { persisted: async () => false, persist: async () => false } as unknown as StorageManager
    const broken = {
      persisted: async () => {
        throw new Error('Not allowed')
      },
      persist: async () => true,
    } as unknown as StorageManager

    await expect(requestPersistentStorage(undefined)).resolves.toBe(false)
    await expect(requestPersistentStorage(refused)).resolves.toBe(false)
    await expect(requestPersistentStorage(broken)).resolves.toBe(false)
  })
})
