import { describe, expect, it } from 'vitest'
import {
  createClaim,
  remainingSumInsured,
  settlementAmount,
  validateClaimInput,
  type ClaimInput,
} from '../src/domain/claims'
import { periodAt, periodOn, policyPeriods } from '../src/domain/periods'
import { amountPaid, outstandingInstalments, policyInstalments } from '../src/domain/payments'
import { cancellationBalance, cancellationRefund, cancelPolicy, issuePolicy, renewPolicy } from '../src/domain/policies'
import { createQuote } from '../src/domain/rating'
import type { PremiumBreakdown } from '../src/domain/types'

const start = new Date('2026-01-01T00:00:00.000Z')
const quote = createQuote(
  {
    productId: 'home',
    applicant: {
      fullName: 'Priya Shah',
      email: 'priya@example.com',
      dateOfBirth: '1980-06-15',
      postcode: 'BS1 4ST',
    },
    sumInsured: 200000,
    excess: 300,
    coverageIds: [],
    riskAnswers: { propertyType: 'terraced', security: 'locks', floodRisk: 'low' },
    existingPolicies: 0,
  },
  { id: 'quote-1', sequence: 1, now: start },
)
const yearly = (total: number): PremiumBreakdown => ({ ...quote.premium, total })
// £1 a day in the first period and £2 a day in the second.
const first = issuePolicy({ ...quote, premium: yearly(365) }, { id: 'p', sequence: 1, startDate: start })
const renewedEarly = {
  ...renewPolicy(first, new Date('2026-12-12T00:00:00.000Z'), yearly(730)),
  sumInsured: 100000,
}

const claimOn = (incidentDate: string, amountClaimed = 1000): ClaimInput => ({
  policyNumber: first.policyNumber,
  incidentDate,
  description: 'A burst pipe flooded the kitchen floor.',
  amountClaimed,
})

describe('period history', () => {
  it('keeps the earlier period and its terms when a policy is renewed', () => {
    const [previous, current] = policyPeriods(renewedEarly)
    expect(previous).toMatchObject({
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2027-01-01T00:00:00.000Z',
      sumInsured: 200000,
      premium: { total: 365 },
    })
    expect(current).toMatchObject({ startDate: '2027-01-01T00:00:00.000Z', sumInsured: 100000 })
    expect(policyPeriods(renewPolicy(renewedEarly, new Date('2027-12-20T00:00:00.000Z')))).toHaveLength(3)
  })

  it('puts the last day in the old period and the day it ends in the new one', () => {
    expect(periodOn(renewedEarly, new Date('2026-12-31'))?.sumInsured).toBe(200000)
    expect(periodOn(renewedEarly, new Date('2027-01-01'))?.sumInsured).toBe(100000)
    expect(periodOn(renewedEarly, new Date('2025-12-31'))).toBeUndefined()
    expect(periodOn(renewedEarly, new Date('2028-01-01'))).toBeUndefined()
  })

  it('finds cover at exact instants without changing the date-only claims lookup', () => {
    const midday = issuePolicy(quote, { id: 'midday', sequence: 2, startDate: new Date('2026-01-01T12:00:00Z') })
    const renewed = renewPolicy(midday, new Date('2026-12-20T00:00:00Z'))
    expect(periodAt(midday, new Date('2026-01-01T11:59:59Z'))).toBeUndefined()
    expect(periodAt(midday, new Date('2027-01-01T11:59:59Z'))?.startDate).toBe(midday.startDate)
    expect(periodAt(midday, new Date('2027-01-01T12:00:00Z'))).toBeUndefined()
    expect(periodAt(renewed, new Date('2027-01-01T11:59:59Z'))?.startDate).toBe(midday.startDate)
    expect(periodAt(renewed, new Date('2027-01-01T12:00:00Z'))?.startDate).toBe(renewed.startDate)
    expect(periodOn(renewed, new Date('2027-01-01T00:00:00Z'))?.startDate).toBe(renewed.startDate)
  })
})

describe('claims after renewal', () => {
  const now = new Date('2027-02-01T00:00:00.000Z')

  it('takes a claim for the old period against its own sum insured', () => {
    expect(validateClaimInput(claimOn('2026-12-31', 150000), renewedEarly, now)).toEqual([])
    expect(validateClaimInput(claimOn('2027-01-01', 150000), renewedEarly, now)).toEqual([
      'The amount claimed cannot exceed the sum insured.',
    ])
  })

  it('does not let a claim in one period use up the sum insured of another', () => {
    const old = createClaim(claimOn('2026-12-31', 180000), renewedEarly, { id: 'c', sequence: 1, now })
    expect(remainingSumInsured(renewedEarly, [old], new Date('2026-06-01'))).toBe(20000)
    expect(remainingSumInsured(renewedEarly, [old], new Date('2027-01-15'))).toBe(100000)
    expect(validateClaimInput(claimOn('2026-06-01', 20001), renewedEarly, now, [old])[0]).toMatch(
      /you can claim up to £20,000.00/,
    )
  })

  it('settles on the terms of the period the incident happened in', () => {
    const changed = { ...renewedEarly, excess: 500 }
    const old = createClaim(claimOn('2026-12-31', 1000), changed, { id: 'c', sequence: 1, now })
    const recent = createClaim(claimOn('2027-01-01', 1000), changed, { id: 'd', sequence: 2, now })
    expect(settlementAmount(old, changed)).toBe(700)
    expect(settlementAmount(recent, changed)).toBe(500)
  })

  it('refuses incidents before cover, after it and while the policy had lapsed', () => {
    const reinstated = renewPolicy(first, new Date('2027-01-20T00:00:00.000Z'))
    expect(validateClaimInput(claimOn('2025-12-31'), reinstated, now)).toEqual([
      'The incident happened before the policy started.',
    ])
    expect(validateClaimInput(claimOn('2027-01-10'), reinstated, now)).toEqual([
      'The incident happened between two periods of cover, when the policy had lapsed.',
    ])
    expect(validateClaimInput(claimOn('2027-01-20'), reinstated, now)).toEqual([])
    expect(
      validateClaimInput(claimOn('2028-01-20'), reinstated, new Date('2028-03-01T00:00:00.000Z')),
    ).toEqual(['The incident happened after the policy ended.'])
  })
})

describe('cancellation across a renewal', () => {
  const early = new Date('2026-12-22T00:00:00.000Z')

  it('returns the new period in full and the unused days of the one still running', () => {
    expect(cancellationRefund(renewedEarly, early)).toBe(730 + 10)
  })

  it('returns only the current period once the old one has ended', () => {
    expect(cancellationRefund(renewedEarly, new Date('2027-01-11T00:00:00.000Z'))).toBe(710)
  })

  it('keeps only the premium of the period a claim was made in', () => {
    const now = new Date('2027-01-11T00:00:00.000Z')
    const old = createClaim(claimOn('2026-12-01'), renewedEarly, { id: 'c', sequence: 1, now })
    const recent = createClaim(claimOn('2027-01-02'), renewedEarly, { id: 'd', sequence: 2, now })
    expect(cancellationRefund(renewedEarly, early, [old])).toBe(730)
    expect(cancellationRefund(renewedEarly, now, [old])).toBe(710)
    expect(cancellationRefund(renewedEarly, now, [recent])).toBe(0)
  })

  it('gives the same refund when the policy is cancelled', () => {
    const cancelled = cancelPolicy(renewedEarly, early)
    expect(cancelled).toMatchObject({ status: 'cancelled', refund: 740 })
    expect(cancelled.previousPeriods).toHaveLength(1)
    expect(cancelled.previousPeriods![0].billing!.instalments.at(-1)).toMatchObject({
      description: 'Cancellation refund',
      amount: -10,
    })
    expect(cancelled.billing!.instalments.at(-1)).toMatchObject({
      description: 'Cancellation refund',
      amount: -730,
    })
  })

  it('rounds each period settlement to currency precision', () => {
    const previous = renewedEarly.previousPeriods![0]
    const policy = {
      ...renewedEarly,
      previousPeriods: [{
        ...previous,
        billing: {
          ...previous.billing!,
          instalments: previous.billing!.instalments.map((instalment) => ({
            ...instalment,
            amount: instalment.amount + 0.01,
          })),
        },
      }],
    }

    const cancelled = cancelPolicy(policy, early)
    expect(cancelled.previousPeriods![0].billing!.instalments.at(-1)?.amount).toBe(-10.01)
    expect(cancelled.refund).toBe(740.01)
  })

  it.each([
    { credit: 100, balance: 967.12 },
    { credit: 1067.12, balance: 0 },
    { credit: 1200, balance: -132.88 },
  ])('offsets a £$credit renewal credit against the old period debt', ({ credit, balance }) => {
    const previous = renewedEarly.previousPeriods![0]
    const paid = previous.billing!.instalments[0]
    const policy = {
      ...renewedEarly,
      previousPeriods: [{
        ...previous,
        billing: {
          frequency: 'monthly' as const,
          instalments: [
            { ...paid, amount: 100 },
            { ...paid, id: 'unpaid', amount: 1067.12, paidAt: undefined },
          ],
        },
      }],
      billing: {
        ...renewedEarly.billing!,
        instalments: [{ ...renewedEarly.billing!.instalments[0], amount: credit }],
      },
    }
    const claim = createClaim(claimOn('2026-12-01'), policy, { id: 'c', sequence: 1, now: early })
    expect(cancellationBalance(policy, early, [claim])).toBe(balance)

    const cancelled = cancelPolicy(policy, early, [claim])
    const due = outstandingInstalments(cancelled, early).reduce((sum, item) => sum + item.amount, 0)
    const refunds = policyInstalments(cancelled).filter((item) => item.description === 'Cancellation refund')
    expect(due).toBe(Math.max(0, balance))
    expect(refunds.reduce((sum, item) => sum - item.amount, 0)).toBe(Math.max(0, -balance))
    expect(cancelled.refund).toBe(Math.max(0, -balance))
    expect(amountPaid(cancelled.billing!)).toBe(credit - Math.max(0, -balance))
  })

  it('offsets a legacy prepaid period without billing against a recorded debt', () => {
    const previous = renewedEarly.previousPeriods![0]
    const paid = previous.billing!.instalments[0]
    const policy = {
      ...renewedEarly,
      billing: undefined,
      previousPeriods: [{
        ...previous,
        billing: {
          frequency: 'monthly' as const,
          instalments: [
            { ...paid, amount: 100 },
            { ...paid, id: 'unpaid', amount: 1067.12, paidAt: undefined },
          ],
        },
      }],
    }
    const claim = createClaim(claimOn('2026-12-01'), policy, { id: 'c', sequence: 1, now: early })
    const cancelled = cancelPolicy(policy, early, [claim])
    expect(cancellationBalance(policy, early, [claim])).toBe(337.12)
    expect(outstandingInstalments(cancelled, early).map((item) => item.amount)).toEqual([337.12])
  })
})
