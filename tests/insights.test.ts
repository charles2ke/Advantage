import { afterEach, describe, expect, it } from 'vitest'
import { bundleOffers, coverageGaps } from '../src/domain/advice'
import { advanceClaim, createClaim } from '../src/domain/claims'
import { formatDate, setFormatLocale } from '../src/domain/format'
import { markets } from '../src/domain/markets'
import { notificationsOn } from '../src/domain/notifications'
import { instalmentStatus, payInstalment, policyInstalments } from '../src/domain/payments'
import { issuePolicy } from '../src/domain/policies'
import { createQuote, ratePremium } from '../src/domain/rating'
import {
  defaultSettings,
  isIntegrationEnabled,
  postcodeError,
  validateSettings,
} from '../src/domain/settings'
import type { QuoteInput } from '../src/domain/types'

const start = new Date('2026-01-01T00:00:00.000Z')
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
  coverageIds: ['accidental'],
  riskAnswers: { propertyType: 'terraced', security: 'locks', floodRisk: 'low' },
  existingPolicies: 0,
}
const quote = createQuote(input, { id: 'quote-1', sequence: 1, now: start })
const policy = issuePolicy(quote, { id: 'p', sequence: 1, startDate: start, frequency: 'monthly' })
const on = (date: string) => new Date(`${date}T00:00:00.000Z`)

describe('instalment status', () => {
  const second = policyInstalments(policy)[1]

  it('moves from upcoming to due to missed after seven days', () => {
    expect(instalmentStatus(second, on('2026-01-31'))).toBe('upcoming')
    expect(instalmentStatus(second, on('2026-02-01'))).toBe('due')
    expect(instalmentStatus(second, on('2026-02-08'))).toBe('due')
    expect(instalmentStatus(second, on('2026-02-09'))).toBe('missed')
  })

  it('records a payment once', () => {
    const paid = payInstalment(policy, second.id, on('2026-02-10'))
    expect(instalmentStatus(policyInstalments(paid)[1], on('2026-02-10'))).toBe('paid')
    expect(payInstalment(paid, second.id, on('2026-02-11'))).toBe(paid)
    expect(payInstalment(policy, 'nope', on('2026-02-11'))).toBe(policy)
  })
})

describe('notifications', () => {
  const none = { settings: defaultSettings, quotes: [], policies: [], claims: [] }
  const kinds = (source: Partial<typeof none> | object, date: string) =>
    notificationsOn({ ...none, ...source }, on(date)).map((item) => item.kind)

  it('mentions a quote in its last week, unless it was bought', () => {
    expect(kinds({ quotes: [quote] }, '2026-01-20')).toEqual([])
    expect(kinds({ quotes: [quote] }, '2026-01-25')).toEqual(['quote-expiring'])
    expect(kinds({ quotes: [quote] }, '2026-02-05')).toEqual([])
    expect(kinds({ quotes: [quote], policies: [policy] }, '2026-01-25')).toEqual([])
  })

  it('follows a policy from renewal to lapse', () => {
    const annual = issuePolicy(quote, { id: 'p', sequence: 1, startDate: start })
    expect(kinds({ policies: [annual] }, '2026-11-01')).toEqual([])
    expect(kinds({ policies: [annual] }, '2026-12-05')).toEqual(['renewal-open'])
    expect(kinds({ policies: [annual] }, '2027-01-02')).toEqual(['policy-lapsed'])
    expect(kinds({ policies: [annual] }, '2027-06-01')).toEqual([])
  })

  it('names each payment and claim event once', () => {
    const due = notificationsOn({ ...none, policies: [policy] }, on('2026-02-01'))
    const missed = notificationsOn({ ...none, policies: [policy] }, on('2026-02-20'))
    expect(due.map((item) => item.kind)).toEqual(['payment-due'])
    expect(missed.map((item) => item.kind)).toEqual(['payment-missed'])
    expect(due[0].id).not.toBe(missed[0].id)

    const claim = createClaim(
      { policyNumber: policy.policyNumber, incidentDate: '2026-01-05', description: 'A pipe burst.', amountClaimed: 900 },
      policy,
      { id: 'c', sequence: 1, now: on('2026-01-06') },
    )
    expect(kinds({ claims: [claim] }, '2026-01-06')).toEqual([])
    const reviewed = advanceClaim(claim, 'in_review', 'With a handler.', on('2026-01-07'))
    const [update] = notificationsOn({ ...none, policies: [policy], claims: [reviewed] }, on('2026-01-08'))
    expect(update).toMatchObject({ kind: 'claim-updated', email: 'priya@example.com' })
  })
})

describe('coverage gaps', () => {
  it('points out missing accidental damage and an unchanged sum insured', () => {
    expect(coverageGaps(policy)).toEqual([])
    expect(coverageGaps({ ...policy, coverageIds: [] }).map((gap) => gap.id)).toEqual(['no-accidental-damage'])
    expect(coverageGaps({ ...policy, previousPeriods: [policy] }).map((gap) => gap.id)).toEqual([
      'unchanged-sum-insured',
    ])
  })
})

describe('bundle offers', () => {
  const offers = (existingPolicies: number) =>
    bundleOffers({
      productId: 'auto',
      applicant: input.applicant,
      existingPolicies,
      heldProducts: [],
      settings: defaultSettings,
      now: start,
    })

  it('offers the loyalty discount on the products not held yet', () => {
    expect(offers(0).map((offer) => offer.productId)).toEqual(['home', 'life', 'travel'])
    expect(offers(0).every((offer) => offer.saving > 0)).toBe(true)
  })

  it('offers nothing when the discount is already at its limit', () => {
    expect(offers(3)).toEqual([])
  })
})

describe('markets', () => {
  afterEach(() => setFormatLocale('en-GB'))

  it('checks postcodes by country', () => {
    for (const market of markets) {
      expect(postcodeError(market.postcodeExample, { market: market.id })).toBeUndefined()
    }
    expect(postcodeError('SW1A 1AA', { market: 'US' })).toMatch(/ZIP code, such as 10001/)
    expect(postcodeError('', { market: 'DE' })).toMatch(/^Enter a Postcode/)
    expect(postcodeError('', { market: 'IE' })).toBe('Enter an Eircode.')
    expect(postcodeError('', { market: 'GB' })).toBe('Enter a postcode.')
    expect(postcodeError('invalid', { market: 'IE' })).toBe('Enter a valid Eircode, such as D02 X285.')
  })

  it('turns the UK address lookup off elsewhere and writes dates locally', () => {
    expect(isIntegrationEnabled({ ...defaultSettings, market: 'US' }, 'addressLookup')).toBe(false)
    expect(isIntegrationEnabled({ ...defaultSettings, market: 'US' }, 'exchangeRates')).toBe(true)
    const british = formatDate('2026-03-04')
    setFormatLocale('en-US')
    expect(formatDate('2026-03-04')).not.toBe(british)
  })

  it('formats a notification with an explicit market locale', () => {
    const [british, american] = ['en-GB', 'en-US'].map((locale) => ({
      locale,
      value: formatDate('2026-03-04', locale),
    }))
    expect(american.value).not.toBe(british.value)
  })

  it('needs a tax label', () => {
    expect(validateSettings({ ...defaultSettings, taxLabel: ' ' })).toContain(
      'Enter the name of the tax on the premium.',
    )
  })
})

it('rates the same with and without an empty list of people', () => {
  expect(ratePremium({ ...input, additionalPeople: [] }, start, defaultSettings)).toEqual(quote.premium)
})
