import { describe, expect, it } from 'vitest'
import type { QuoteInput } from '../src/domain/types'
import { appReducer, type AppAction } from '../src/state/appReducer'
import { claimsForPolicy, policyByNumber, policyForQuote } from '../src/state/selectors'
import { emptyState } from '../src/state/storage'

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
  coverageIds: [],
  riskAnswers: { destination: 'europe', tripType: 'single' },
  existingPolicies: 0,
}

function buy(id: string): AppAction[] {
  return [
    { type: 'quote/created', id: `q-${id}`, input: quoteInput, now },
    { type: 'quote/accepted', id, quoteId: `q-${id}`, now },
  ]
}

function claim(id: string, policyNumber: string): AppAction {
  return {
    type: 'claim/created',
    id,
    input: {
      policyNumber,
      incidentDate: '2026-02-10',
      description: 'Suitcase did not arrive at the destination airport.',
      amountClaimed: 100,
    },
    now: '2026-02-11T00:00:00.000Z',
  }
}

const state = [
  ...buy('p1'),
  ...buy('p2'),
  claim('c1', 'ADV-TRAVEL-000001'),
  claim('c2', 'ADV-TRAVEL-000002'),
  claim('c3', 'ADV-TRAVEL-000001'),
].reduce(appReducer, emptyState)

describe('indexed lookups', () => {
  it('finds a policy by its number or by the quote it was bought from', () => {
    expect(policyByNumber(state, 'ADV-TRAVEL-000002')?.id).toBe('p2')
    expect(policyForQuote(state, 'QT-TRAVEL-00001')?.id).toBe('p1')
    expect(policyByNumber(state, 'ADV-TRAVEL-999999')).toBeUndefined()
    expect(policyForQuote(state, 'QT-TRAVEL-99999')).toBeUndefined()
  })

  it('lists the claims against a policy in stored order', () => {
    expect(claimsForPolicy(state, 'ADV-TRAVEL-000001').map((found) => found.id)).toEqual(['c3', 'c1'])
    expect(claimsForPolicy(state, 'ADV-TRAVEL-999999')).toEqual([])
  })

  it('reuses an index until the list changes', () => {
    const first = claimsForPolicy(state, 'ADV-TRAVEL-000002')
    expect(claimsForPolicy(state, 'ADV-TRAVEL-000002')).toBe(first)

    const cancelled = appReducer(state, { type: 'policy/cancelled', policyId: 'p2', now })
    expect(policyByNumber(cancelled, 'ADV-TRAVEL-000002')?.status).toBe('cancelled')
    expect(policyByNumber(state, 'ADV-TRAVEL-000002')?.status).toBe('active')

    const another = appReducer(state, claim('c4', 'ADV-TRAVEL-000002'))
    expect(claimsForPolicy(another, 'ADV-TRAVEL-000002').map((found) => found.id)).toEqual(['c4', 'c2'])
  })

  it('matches a linear search when numbers repeat', () => {
    const duplicated = { ...state, policies: [...state.policies, { ...state.policies[0], id: 'copy' }] }
    expect(policyByNumber(duplicated, state.policies[0].policyNumber)).toBe(duplicated.policies[0])
  })
})
