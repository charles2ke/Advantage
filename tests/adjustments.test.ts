import { describe, expect, it } from 'vitest'
import {
  adjustmentPreviewsMatch,
  adjustPolicy,
  previewAdjustment,
  validateAdjustment,
  type PolicyAdjustment,
} from '../src/domain/adjustments'
import { createClaim, settlementAmount, validateClaimInput } from '../src/domain/claims'
import { adjustBilling, amountPaid, describePaymentPlan, payInstalment, policyInstalments } from '../src/domain/payments'
import { coverTerms, latestPeriod, policyPeriods } from '../src/domain/periods'
import { cancellationBalance, cancellationRefund, issuePolicy, renewPolicy } from '../src/domain/policies'
import { createQuote, ratePremium } from '../src/domain/rating'
import { defaultSettings } from '../src/domain/settings'
import type { Claim, PaymentFrequency, Policy, QuoteInput } from '../src/domain/types'

const start = new Date('2026-01-01T00:00:00.000Z')
// The change applies from 2 July: 183 of the 365 days are left.
const now = new Date('2026-07-01T12:00:00.000Z')
const input: QuoteInput = {
  productId: 'home',
  applicant: {
    fullName: 'Priya Shah',
    email: 'priya@example.com',
    dateOfBirth: '1980-06-15',
    postcode: 'BS1 4ST',
  },
  sumInsured: 250000,
  excess: 300,
  coverageIds: [],
  riskAnswers: { propertyType: 'terraced', security: 'locks', floodRisk: 'low' },
  existingPolicies: 0,
}
const quote = createQuote(input, { id: 'quote-1', sequence: 1, now: start })
const issue = (frequency: PaymentFrequency = 'annual') =>
  issuePolicy(quote, { id: 'p', sequence: 1, startDate: start, frequency })
const options = (claims: Claim[] = []) => ({
  now,
  settings: defaultSettings,
  claims,
  existingPolicies: 0,
})

it('formats adjustment validation and descriptions with an explicit market locale', () => {
  const policy = issue()
  const british = validateAdjustment(
    policy,
    { sumInsured: 1 },
    now,
    [],
    defaultSettings,
    'en-GB',
  )
  const german = validateAdjustment(
    policy,
    { sumInsured: 1 },
    now,
    [],
    defaultSettings,
    'de-DE',
  )
  expect(german[0]).not.toBe(british[0])

  const britishPreview = previewAdjustment(policy, more, { ...options(), locale: 'en-GB' })
  const germanPreview = previewAdjustment(policy, more, { ...options(), locale: 'de-DE' })
  expect(germanPreview.changes).not.toEqual(britishPreview.changes)
})

it('keeps the agreed monthly liability when a claim withholds a reduction', () => {
  const policy = issue('monthly')
  const claims = [claimOn('2026-03-01', 500, policy)]
  const changed = adjustPolicy(policy, { sumInsured: 100000 }, { ...options(claims), id: 'e1' })
  const scheduled = changed.billing!.instalments.reduce(
    (total, instalment) => total + instalment.amount,
    0,
  )

  expect(changed.endorsements![0].adjustment).toBe(0)
  expect(cancellationBalance(changed, new Date('2026-07-02T00:00:00.000Z'), claims)).toBeCloseTo(
    scheduled - amountPaid(changed.billing!),
    2,
  )
})
const check = (policy: Policy, change: PolicyAdjustment, claims: Claim[] = []) =>
  validateAdjustment(policy, change, now, claims, defaultSettings)
const more: PolicyAdjustment = { sumInsured: 400000 }
const claimOn = (incidentDate: string, amountClaimed: number, policy: Policy) =>
  createClaim(
    {
      policyNumber: policy.policyNumber,
      incidentDate,
      description: 'A burst pipe flooded the kitchen floor.',
      amountClaimed,
    },
    policy,
    { id: `claim-${incidentDate}`, sequence: 1, now },
  )

describe('pricing a change', () => {
  it('offsets an annual reduction against unpaid change charges before refunding', () => {
    const original = issue().billing!
    const effectiveDate = new Date('2026-07-02T00:00:00.000Z')
    const upgrade = adjustBilling(original, 50, { id: 'up', now, effectiveDate })
    const matched = adjustBilling(upgrade, -50, { id: 'down', now, effectiveDate })
    expect(matched.instalments).toEqual(original.instalments)

    const reduced = adjustBilling(upgrade, -70, { id: 'down-more', now, effectiveDate })
    expect(reduced.instalments).toHaveLength(original.instalments.length + 1)
    expect(reduced.instalments.at(-1)).toMatchObject({
      amount: -20,
      description: 'Refund for mid-term change',
      paidAt: now.toISOString(),
    })
  })

  it('compares the complete preview regardless of object property order', () => {
    const preview = previewAdjustment(issue(), more, options())
    const reordered = {
      ...preview,
      newPremium: Object.fromEntries(
        Object.entries(preview.newPremium).reverse(),
      ) as typeof preview.newPremium,
    }

    expect(adjustmentPreviewsMatch(preview, reordered)).toBe(true)
    expect(
      adjustmentPreviewsMatch(preview, {
        ...reordered,
        effectiveDate: '2026-07-03T00:00:00.000Z',
      }),
    ).toBe(false)
  })

  it('binds the full terms of every future period, even when the amount is unchanged', () => {
    const december = new Date('2026-12-20T00:00:00.000Z')
    const renewed = renewPolicy(issue(), december)
    const preview = previewAdjustment(renewed, more, { ...options(), now: december })
    const alteredFutureTerms = {
      ...preview,
      periods: preview.periods.map((period, index) =>
        index === 1
          ? { ...period, before: { ...period.before, excess: period.before.excess + 1 } }
          : period,
      ),
    }

    expect(preview.periods).toHaveLength(2)
    expect(preview.periods.map((period) => period.after.sumInsured)).toEqual([400000, 400000])
    expect(alteredFutureTerms.amount).toBe(preview.amount)
    expect(adjustmentPreviewsMatch(preview, alteredFutureTerms)).toBe(false)
  })

  it('charges the re-rated difference for the days left', () => {
    const preview = previewAdjustment(issue(), more, options())
    const rerated = ratePremium({ ...input, ...more }, start, defaultSettings)
    expect(preview.newPremium).toEqual(rerated)
    expect(preview.effectiveDate).toBe('2026-07-02T00:00:00.000Z')
    expect(preview.adjustment).toBeCloseTo(((rerated.total - quote.premium.total) * 183) / 365, 2)
    expect(preview.amount).toBe(preview.adjustment)
    expect(preview.changes).toEqual([
      { label: expect.any(String), from: '£250,000', to: '£400,000' },
    ])
  })

  it('prices only the change when the rates have moved since the policy was bought', () => {
    const settings = { ...defaultSettings, taxRate: 0.4 }
    const preview = previewAdjustment(issue(), { postcode: 'M1 1AE' }, { ...options(), settings })
    expect(preview.adjustment).toBe(0)
    expect(preview.newPremium).toEqual(quote.premium)
  })

  it('rejects an adjustment when anchoring would make a period premium non-positive', () => {
    const motorInput: QuoteInput = {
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
      existingPolicies: 0,
    }
    const motorQuote = createQuote(motorInput, { id: 'motor-quote', sequence: 2, now: start })
    const policy = {
      ...issuePolicy(motorQuote, {
        id: 'motor-policy',
        sequence: 2,
        startDate: start,
      }),
      premium: { ...motorQuote.premium, total: 1, monthly: 1 },
    }
    const change = { sumInsured: 2000 }
    const reference = ratePremium(motorInput, start, defaultSettings)
    const rerated = ratePremium({ ...motorInput, ...change }, start, defaultSettings)

    expect(1 + rerated.total - reference.total).toBeLessThanOrEqual(0)
    expect(
      validateAdjustment(policy, change, now, [], defaultSettings, undefined, 0),
    ).toContain(
      'This change would make the premium for a period of cover non-positive and cannot be made.',
    )
    expect(() => previewAdjustment(policy, change, options())).toThrow(
      'This change would make the premium for a period of cover non-positive and cannot be made.',
    )
  })

  it('rejects a motor adjustment made unpriceable by changed tax and loyalty settings', () => {
    const motorInput: QuoteInput = {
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
      existingPolicies: 1,
    }
    const priorSettings = {
      ...defaultSettings,
      taxRate: 0,
      loyaltyDiscountPerPolicy: 0.5,
      maxLoyaltyDiscount: 0.5,
    }
    const currentSettings = {
      ...defaultSettings,
      taxRate: 0.5,
      loyaltyDiscountPerPolicy: 0,
      maxLoyaltyDiscount: 0,
    }
    const quote = createQuote(motorInput, {
      id: 'priced-before-tariff-change',
      sequence: 3,
      now: start,
      settings: priorSettings,
    })
    const policy = issuePolicy(quote, {
      id: 'policy-priced-before-tariff-change',
      sequence: 3,
      startDate: start,
    })
    const change = { sumInsured: 90000 }
    const currentRate = ratePremium(motorInput, start, currentSettings)
    const changedRate = ratePremium({ ...motorInput, ...change }, start, currentSettings)

    expect(quote.premium.total + changedRate.total - currentRate.total).toBeLessThanOrEqual(0)
    expect(changedRate.total).toBeGreaterThan(0)
    expect(
      validateAdjustment(policy, change, now, [], currentSettings, undefined, 1),
    ).toContain(
      'This change would make the premium for a period of cover non-positive and cannot be made.',
    )
    expect(() =>
      previewAdjustment(policy, change, {
        ...options(),
        settings: currentSettings,
        existingPolicies: 1,
      }),
    ).toThrow(
      'This change would make the premium for a period of cover non-positive and cannot be made.',
    )
  })

  it('uses the same existing-policy count as preview pricing during validation', () => {
    const change = { sumInsured: 20000 }
    const prices = (existingPolicies: number) => ({
      current: ratePremium({ ...input, existingPolicies }, start, defaultSettings),
      changed: ratePremium({ ...input, ...change, existingPolicies }, start, defaultSettings),
    })
    const withoutLoyalty = prices(0)
    const withLoyalty = prices(1)
    const totalReduction0 = withoutLoyalty.current.total - withoutLoyalty.changed.total
    const totalReduction1 = withLoyalty.current.total - withLoyalty.changed.total
    const monthlyReduction0 = withoutLoyalty.current.monthly - withoutLoyalty.changed.monthly
    const monthlyReduction1 = withLoyalty.current.monthly - withLoyalty.changed.monthly
    const policy = {
      ...issue(),
      premium: {
        ...quote.premium,
        total: (totalReduction0 + totalReduction1) / 2,
        monthly: (monthlyReduction0 + monthlyReduction1) / 2,
      },
    }

    expect(totalReduction0).toBeGreaterThan(totalReduction1)
    expect(
      validateAdjustment(policy, change, now, [], defaultSettings, undefined, 0),
    ).toContain(
      'This change would make the premium for a period of cover non-positive and cannot be made.',
    )
    expect(validateAdjustment(policy, change, now, [], defaultSettings, undefined, 1)).toEqual([])
    expect(
      previewAdjustment(policy, change, { ...options(), existingPolicies: 1 }).newPremium.total,
    ).toBeGreaterThan(0)
  })

  it('returns money for less cover, unless a claim has been made', () => {
    const policy = issue()
    const less = { sumInsured: 100000 }
    expect(previewAdjustment(policy, less, options()).adjustment).toBeLessThan(0)
    const claims = [claimOn('2026-03-01', 500, policy)]
    expect(previewAdjustment(policy, less, options(claims))).toMatchObject({
      adjustment: 0,
      refundWithheld: true,
    })
  })

  it('loads the premium for each person added', () => {
    const preview = previewAdjustment(
      issue(),
      { additionalPeople: [{ fullName: 'Sam Shah', dateOfBirth: '1982-02-02' }] },
      options(),
    )
    expect(preview.changes[0].to).toMatch(/Sam Shah/)
    expect(preview.newPremium.total).toBeGreaterThanOrEqual(quote.premium.total)
  })
})

describe('making a change', () => {
  it('records it on the policy and charges it as one payment', () => {
    const changed = adjustPolicy(issue(), more, { ...options(), id: 'e1' })
    expect(changed.sumInsured).toBe(400000)
    expect(changed.endorsements).toHaveLength(1)
    const [endorsement] = changed.endorsements!
    expect(endorsement).toMatchObject({ id: 'e1', at: now.toISOString() })
    expect(endorsement.previousTerms.sumInsured).toBe(250000)
    expect(policyInstalments(changed)[1]).toMatchObject({ amount: endorsement.adjustment })
  })

  it('spreads it over the instalments left when paying monthly', () => {
    const changed = adjustPolicy(issue('monthly'), more, { ...options(), id: 'e1' })
    const amounts = policyInstalments(changed).map((instalment) => instalment.amount)
    expect(amounts).toHaveLength(12)
    expect(amounts.slice(0, 7)).toEqual(Array(7).fill(quote.premium.monthly))
    const added = amounts.reduce((total, amount) => total + amount, 0) - quote.premium.monthly * 12
    expect(added).toBeCloseTo(previewAdjustment(issue('monthly'), more, options()).amount, 2)
  })

  it('keeps the old terms for incidents before the change', () => {
    const changed = adjustPolicy(issue(), { sumInsured: 400000, excess: 500 }, { ...options(), id: 'e1' })
    const before = claimOn('2026-07-01', 300000, changed)
    expect(validateClaimInput(before, changed, new Date('2026-08-01'))).toEqual([
      'The amount claimed cannot exceed the sum insured.',
    ])
    expect(validateClaimInput({ ...before, incidentDate: '2026-07-02' }, changed, new Date('2026-08-01'))).toEqual([])
    expect(settlementAmount(claimOn('2026-07-01', 1000, changed), changed)).toBe(700)
    expect(settlementAmount(claimOn('2026-07-02', 1000, changed), changed)).toBe(500)
  })

  it('returns the changed premium for the unused days when cancelled the next day', () => {
    const changed = adjustPolicy(issue(), more, { ...options(), id: 'e1' })
    const paid = previewAdjustment(issue(), more, options())
    // The extra has not been paid yet, so the refund comes out of what was paid at the start.
    const refund = cancellationRefund(changed, new Date('2026-07-02T00:00:00.000Z'))
    expect(refund).toBeCloseTo((quote.premium.total * 183) / 365, 1)
    expect(paid.adjustment).toBeGreaterThan(0)
  })

  it('creates a paid annual ledger for older policies without billing', () => {
    const first = adjustPolicy(issue(), more, { ...options(), id: 'e1' })
    const legacy = { ...first }
    delete (legacy as Partial<Policy>).billing
    const next = adjustPolicy(legacy, { excess: 150 }, { ...options(), id: 'e2' })
    const billing = next.billing!
    const historicalEndorsement = first.endorsements![0]

    expect(billing.frequency).toBe('annual')
    expect(billing.instalments[0]).toMatchObject({
      amount: quote.premium.total + historicalEndorsement.chargedAmount!,
      paidAt: start.toISOString(),
    })
    const previous = ratePremium({ ...input, ...more }, start, defaultSettings)
    const rerated = ratePremium({ ...input, ...more, excess: 150 }, start, defaultSettings)
    const adjustment = Math.round(((rerated.total - previous.total) * 183 * 100) / 365) / 100
    expect(billing.instalments.find((instalment) => instalment.id === 'change-2026-01-01-e2'))
      .toMatchObject({ amount: adjustment })
  })

  it('changes the upcoming period as well after an early renewal', () => {
    const december = new Date('2026-12-20T00:00:00.000Z')
    const renewed = renewPolicy(issue(), december)
    const changed = adjustPolicy(renewed, more, {
      ...options(),
      now: december,
      id: 'e1',
    })
    expect(policyPeriods(changed).map((period) => period.sumInsured)).toEqual([400000, 400000])
    expect(changed.endorsements?.[0].effectiveDate).toBe('2027-01-01T00:00:00.000Z')
    const changeInstalments = policyInstalments(changed).filter((instalment) =>
      instalment.id.startsWith('change-'),
    )
    expect(new Set(changeInstalments.map((instalment) => instalment.id)).size).toBe(2)
    const paidOnce = payInstalment(changed, changeInstalments[0].id, december)
    const paidTwice = payInstalment(paidOnce, changeInstalments[1].id, december)
    expect(policyInstalments(paidTwice).filter((instalment) => instalment.id.startsWith('change-')).map((item) => Boolean(item.paidAt))).toEqual([true, true])
  })

  it('records the monthly-loaded amount separately from the pro rata adjustment', () => {
    const monthly = issue('monthly')
    const changed = adjustPolicy(monthly, more, { ...options(), id: 'e1' })
    const endorsement = changed.endorsements![0]

    expect(endorsement.chargedAmount).toBeGreaterThan(endorsement.adjustment)
    expect(endorsement.chargedAmount).toBeCloseTo(
      (changed.premium.monthly - monthly.premium.monthly) * 12 * 183 / 365,
      2,
    )
  })
})

describe('checking a change', () => {
  it('refuses changes the product does not allow', () => {
    const policy = issue()
    expect(check(policy, {})).toEqual(['Nothing has been changed yet.'])
    expect(check(policy, { sumInsured: 1 })[0]).toMatch(/must be between/)
    expect(check(policy, { excess: 1 })).toEqual(['Choose one of the excess amounts offered.'])
    expect(check(policy, { coverageIds: ['jetpack'] })).toEqual(['Choose from the optional cover offered.'])
    expect(check(policy, { postcode: ' ' })).toEqual(['Enter a postcode.'])
    expect(check(policy, { riskAnswers: { floodRisk: 'extreme' } })[0]).toMatch(/^Answer the question/)
    expect(check(policy, { additionalPeople: [{ fullName: '', dateOfBirth: '' }] })).toHaveLength(2)
  })

  it('refuses to insure less than has been claimed, or to change an ended policy', () => {
    const policy = issue()
    const claims = [claimOn('2026-03-01', 200000, policy)]
    expect(check(policy, { sumInsured: 150000 }, claims)[0]).toMatch(/already claimed/)
    expect(check({ ...policy, status: 'cancelled' }, more)).toEqual(['Only an active policy can be changed.'])
    expect(
      validateAdjustment(policy, more, new Date('2027-02-01'), [], defaultSettings),
    ).toEqual(['Only an active policy can be changed.'])
  })
})

describe('monthly instalments', () => {
  it('settles the cover used against what has been paid', () => {
    const policy = issue('monthly')
    expect(amountPaid(policy.billing!)).toBe(quote.premium.monthly)
    // Half the year used and one month paid.
    expect(cancellationBalance(policy, new Date('2026-07-02T00:00:00.000Z'))).toBeCloseTo(
      quote.premium.monthly * 12 * (182 / 365) - quote.premium.monthly,
      1,
    )
  })

  it('charges the difference between loaded annual prices, even when the agreed loading differs', () => {
    const original = issue('monthly')
    const policy = { ...original, premium: { ...original.premium, monthly: 100 } }
    for (const change of [more, { sumInsured: 100000 }]) {
      const preview = previewAdjustment(policy, change, options())
      expect(preview.amount).toBeCloseTo(
        (preview.newPremium.monthly - policy.premium.monthly) * 12 * 183 / 365,
        2,
      )
    }
  })

  it('uses the premium of each historical segment when calculating earned cover', () => {
    const original = issue('monthly')
    const old = { ...original, premium: { ...original.premium, total: 365, monthly: 40 } }
    const changed = {
      ...old,
      premium: { ...old.premium, total: 730, monthly: 90 },
      endorsements: [{
        id: 'change', at: now.toISOString(), effectiveDate: '2026-07-02T00:00:00.000Z',
        changes: [], previousTerms: coverTerms(old), adjustment: 0,
      }],
    }
    const paid = amountPaid(changed.billing!)
    expect(cancellationBalance(changed, new Date('2026-07-02'))).toBeCloseTo(480 * 182 / 365 - paid, 2)
    expect(cancellationBalance(changed, new Date('2026-08-01'))).toBeCloseTo(
      (480 * 182 + 1080 * 30) / 365 - paid,
      2,
    )
  })

  it('does not refund a claimed legacy policy without billing', () => {
    const policy = issue()
    const legacy = { ...policy }
    delete (legacy as Partial<Policy>).billing
    const claims = [claimOn('2026-03-01', 500, legacy)]
    expect(cancellationRefund(legacy, now, claims)).toBe(0)
  })

  it('describes the actual instalment amounts, including uneven adjustments', () => {
    const monthly = issue('monthly')
    const changed = adjustPolicy(monthly, more, { ...options(), id: 'e1' })
    const amounts = changed.billing!.instalments.map((item) => item.amount)
    expect(describePaymentPlan(latestPeriod(changed))).toBe(
      `£${Math.min(...amounts).toFixed(2)}–£${Math.max(...amounts).toFixed(2)} per instalment`,
    )
    const annual = adjustPolicy(issue(), more, { ...options(), id: 'e2' })
    expect(describePaymentPlan(latestPeriod(annual))).toContain('plus changes')
  })
})
