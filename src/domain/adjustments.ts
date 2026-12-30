import { getProduct } from './catalog'
import { claimsInPeriod } from './claims'
import { daysBetween, MS_PER_DAY, startOfDay } from './dates'
import { formatDate, formatWholeCurrency } from './format'
import { adjustBilling, createBilling, INSTALMENTS_PER_YEAR } from './payments'
import { coverTerms, policyPeriods, withPeriods } from './periods'
import { policyStatusOn } from './policies'
import { ratePremium, roundCurrency, validateAdditionalPeople } from './rating'
import { postcodeError, type PlatformSettings } from './settings'
import type {
  Claim,
  CoverTerms,
  Endorsement,
  EndorsementChange,
  NamedPerson,
  Policy,
  PolicyPeriod,
  PremiumBreakdown,
  QuoteInput,
} from './types'

/** The changes a policyholder can make mid-term. Anything left out stays as it is. */
export interface PolicyAdjustment {
  postcode?: string
  /** Answers that change with the address, such as the flood risk. */
  riskAnswers?: Record<string, string>
  additionalPeople?: NamedPerson[]
  sumInsured?: number
  excess?: number
  coverageIds?: string[]
}

export interface AdjustmentPreview {
  /** First day the new terms apply to. */
  effectiveDate: string
  changes: EndorsementChange[]
  /** Full before/after terms for every period the change affects. */
  periods: {
    startDate: string
    endDate: string
    effectiveDate: string
    changes: EndorsementChange[]
    before: CoverTerms
    after: CoverTerms
  }[]
  /** Yearly premium before and after the change. */
  currentPremium: PremiumBreakdown
  newPremium: PremiumBreakdown
  /** Pro rata difference for the days left: positive to pay, negative to return. */
  adjustment: number
  /** The difference with any monthly instalment loading, which is what is charged or refunded. */
  amount: number
  /** A reduction is not refunded once a claim has been made in the period. */
  refundWithheld: boolean
}

const NON_POSITIVE_PREMIUM_ERROR =
  'This change would make the premium for a period of cover non-positive and cannot be made.'

function termsSnapshot(period: PolicyPeriod): CoverTerms {
  const terms = coverTerms(period)
  return {
    ...terms,
    holder: { ...terms.holder },
    coverageIds: [...terms.coverageIds],
    riskAnswers: { ...terms.riskAnswers },
    ...(terms.additionalPeople
      ? { additionalPeople: terms.additionalPeople.map((person) => ({ ...person })) }
      : {}),
    premium: { ...terms.premium },
  }
}

/** Compares the exact preview a customer agreed to, without relying on property order. */
export function adjustmentPreviewsMatch(
  agreed: AdjustmentPreview,
  current: AdjustmentPreview,
): boolean {
  return sameJsonValue(agreed, current)
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameJsonValue(value, right[index]))
    )
  }
  if (
    typeof left !== 'object' ||
    left === null ||
    typeof right !== 'object' ||
    right === null
  ) {
    return false
  }
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) =>
        key === rightKeys[index] &&
        sameJsonValue(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key],
        ),
    )
  )
}

/** A change applies from the next day, so it can never alter cover for something that has happened. */
export function adjustmentEffectiveDate(now: Date): Date {
  return new Date(startOfDay(now) + MS_PER_DAY)
}

type Terms = Pick<
  QuoteInput,
  'applicant' | 'riskAnswers' | 'additionalPeople' | 'sumInsured' | 'excess' | 'coverageIds'
>

function currentTerms(period: PolicyPeriod): Terms {
  return {
    applicant: period.holder,
    riskAnswers: period.riskAnswers,
    additionalPeople: period.additionalPeople,
    sumInsured: period.sumInsured,
    excess: period.excess,
    coverageIds: period.coverageIds,
  }
}

function adjustedTerms(period: PolicyPeriod, change: PolicyAdjustment): Terms {
  const terms = currentTerms(period)
  return {
    applicant:
      change.postcode === undefined
        ? terms.applicant
        : { ...terms.applicant, postcode: change.postcode.trim() },
    riskAnswers: change.riskAnswers
      ? { ...terms.riskAnswers, ...change.riskAnswers }
      : terms.riskAnswers,
    additionalPeople:
      change.additionalPeople?.map((person) => ({
        fullName: person.fullName.trim(),
        dateOfBirth: person.dateOfBirth,
      })) ?? terms.additionalPeople,
    sumInsured: change.sumInsured ?? terms.sumInsured,
    excess: change.excess ?? terms.excess,
    coverageIds: change.coverageIds ?? terms.coverageIds,
  }
}

function rateTerms(
  productId: Policy['productId'],
  period: PolicyPeriod,
  terms: Terms,
  settings: PlatformSettings,
  existingPolicies: number,
): PremiumBreakdown {
  return ratePremium(
    { ...terms, productId, existingPolicies },
    new Date(period.startDate),
    settings,
  )
}

function describePeople(people: NamedPerson[] | undefined, locale?: string): string {
  return people?.length
    ? people.map((person) => `${person.fullName} (born ${formatDate(person.dateOfBirth, locale)})`).join(', ')
    : 'Nobody'
}

function describeChanges(policy: Policy, before: Terms, after: Terms, locale?: string): EndorsementChange[] {
  const product = getProduct(policy.productId)
  const extras = (ids: string[]) =>
    product.coverages
      .filter((coverage) => ids.includes(coverage.id))
      .map((coverage) => coverage.name)
      .join(', ') || 'None'
  const answer = (factorId: string, value: string | undefined) =>
    product.riskFactors
      .find((factor) => factor.id === factorId)
      ?.options.find((option) => option.value === value)?.label ?? 'Not answered'

  return [
    { label: 'Address', from: before.applicant.postcode, to: after.applicant.postcode },
    ...product.riskFactors.map((factor) => ({
      label: factor.label,
      from: answer(factor.id, before.riskAnswers[factor.id]),
      to: answer(factor.id, after.riskAnswers[factor.id]),
    })),
    {
      label: 'People added to the policy',
      from: describePeople(before.additionalPeople, locale),
      to: describePeople(after.additionalPeople, locale),
    },
    {
      label: product.sumInsured.label,
      from: formatWholeCurrency(before.sumInsured, locale),
      to: formatWholeCurrency(after.sumInsured, locale),
    },
    {
      label: 'Excess',
      from: formatWholeCurrency(before.excess, locale),
      to: formatWholeCurrency(after.excess, locale),
    },
    { label: 'Optional cover', from: extras(before.coverageIds), to: extras(after.coverageIds) },
  ].filter((change) => change.from !== change.to)
}

/** Periods the change applies to: the one running and, after an early renewal, the next one too. */
function affectedPeriods(policy: Policy, effectiveDate: Date): PolicyPeriod[] {
  return policyPeriods(policy).filter(
    (period) => startOfDay(new Date(period.endDate)) > effectiveDate.getTime(),
  )
}

export function validateAdjustment(
  policy: Policy | undefined,
  change: PolicyAdjustment,
  now: Date,
  claims: Claim[],
  settings: PlatformSettings,
  locale?: string,
  existingPolicies = 0,
): string[] {
  if (!policy) {
    return ['Select the policy to change.']
  }
  if (policyStatusOn(policy, now) !== 'active') {
    return ['Only an active policy can be changed.']
  }
  const effectiveDate = adjustmentEffectiveDate(now)
  const periods = affectedPeriods(policy, effectiveDate)
  if (periods.length === 0) {
    return ['This period of cover ends today. Renew the policy to change it.']
  }

  const product = getProduct(policy.productId)
  const errors: string[] = []
  const terms = adjustedTerms(policy, change)

  if (change.postcode !== undefined) {
    const error = postcodeError(terms.applicant.postcode, settings)
    if (error) {
      errors.push(error)
    }
  }
  if (change.riskAnswers) {
    for (const [id, value] of Object.entries(change.riskAnswers)) {
      const factor = product.riskFactors.find((candidate) => candidate.id === id)
      if (!factor?.options.some((option) => option.value === value)) {
        errors.push(factor ? `Answer the question: ${factor.label}` : `There is no question called ${id}.`)
      }
    }
  }
  if (change.additionalPeople) {
    errors.push(...validateAdditionalPeople(product, change.additionalPeople, now))
  }
  if (change.sumInsured !== undefined) {
    const { min, max, label } = product.sumInsured
    if (!Number.isFinite(change.sumInsured) || change.sumInsured < min || change.sumInsured > max) {
      errors.push(`${label} must be between ${formatWholeCurrency(min, locale)} and ${formatWholeCurrency(max, locale)}.`)
    } else if (
      periods.some(
        (period) =>
          claimsInPeriod(policy, period, claims).reduce(
            (total, claim) => total + claim.amountClaimed,
            0,
          ) > terms.sumInsured,
      )
    ) {
      errors.push(`${label} cannot be less than the amount already claimed in this period of cover.`)
    }
  }
  if (
    change.excess !== undefined &&
    !product.excessOptions.some((option) => option.value === change.excess)
  ) {
    errors.push('Choose one of the excess amounts offered.')
  }
  if (
    change.coverageIds &&
    !change.coverageIds.every((id) => product.coverages.some((coverage) => coverage.id === id))
  ) {
    errors.push('Choose from the optional cover offered.')
  }
  if (
    errors.length === 0 &&
    periods.every((period) => describeChanges(policy, currentTerms(period), adjustedTerms(period, change)).length === 0)
  ) {
    errors.push('Nothing has been changed yet.')
  }
  if (
    errors.length === 0 &&
    periods.some(
      (period) =>
        !anchoredPremium(
          period,
          rateTerms(
            policy.productId,
            period,
            adjustedTerms(period, change),
            settings,
            existingPolicies,
          ),
          rateTerms(
            policy.productId,
            period,
            currentTerms(period),
            settings,
            existingPolicies,
          ),
        ),
    )
  ) {
    errors.push(NON_POSITIVE_PREMIUM_ERROR)
  }
  return [...new Set(errors)]
}

/**
 * Re-rates a period on its new terms. Both sets of terms are rated with the same
 * rules and only the difference is applied to the premium agreed at the start,
 * so a tariff change since then never leaks into the price of a small change.
 */
function rateChange(
  policy: Policy,
  period: PolicyPeriod,
  after: Terms,
  settings: PlatformSettings,
  existingPolicies: number,
): PremiumBreakdown {
  const rated = rateTerms(policy.productId, period, after, settings, existingPolicies)
  const reference = rateTerms(
    policy.productId,
    period,
    currentTerms(period),
    settings,
    existingPolicies,
  )
  const premium = anchoredPremium(period, rated, reference)
  if (!premium) {
    throw new Error(NON_POSITIVE_PREMIUM_ERROR)
  }
  return premium
}

function anchoredPremium(
  period: PolicyPeriod,
  rated: PremiumBreakdown,
  reference: PremiumBreakdown,
): PremiumBreakdown | null {
  const current = period.premium
  const premium = Object.fromEntries(
    (Object.keys(current) as (keyof PremiumBreakdown)[]).map((key) => [
      key,
      roundCurrency(current[key] + rated[key] - reference[key]) + 0,
    ]),
  ) as unknown as PremiumBreakdown
  return premium.total > 0 && premium.monthly > 0 ? premium : null
}

interface AdjustmentOptions {
  id: string
  now: Date
  settings: PlatformSettings
  claims: Claim[]
  locale?: string
  /** Other policies in force, for the loyalty discount. */
  existingPolicies: number
}

interface PeriodAdjustment {
  period: PolicyPeriod
  adjusted: PolicyPeriod
  endorsement: Endorsement
  amount: number
  refundWithheld: boolean
}

function adjustPeriod(
  policy: Policy,
  period: PolicyPeriod,
  change: PolicyAdjustment,
  options: AdjustmentOptions,
): PeriodAdjustment {
  const tomorrow = adjustmentEffectiveDate(options.now)
  const start = new Date(startOfDay(new Date(period.startDate)))
  const effectiveDate = start > tomorrow ? start : tomorrow
  const end = new Date(period.endDate)
  const after = adjustedTerms(period, change)
  const premium = rateChange(policy, period, after, options.settings, options.existingPolicies)
  const share = daysBetween(effectiveDate, end) / daysBetween(start, end)
  const difference = roundCurrency((premium.total - period.premium.total) * share)
  const loadedDifference = period.billing?.frequency === 'monthly'
    ? roundCurrency((premium.monthly - period.premium.monthly) * INSTALMENTS_PER_YEAR * share)
    : difference
  const refundWithheld =
    loadedDifference < 0 && claimsInPeriod(policy, period, options.claims).length > 0
  const adjustment = refundWithheld ? 0 : difference
  const { applicant, ...terms } = after
  const changed: PolicyPeriod = { ...period, ...terms, holder: applicant, premium }
  const amount = refundWithheld ? 0 : loadedDifference
  const endorsement: Endorsement = {
    id: options.id,
    at: options.now.toISOString(),
    effectiveDate: effectiveDate.toISOString(),
    changes: describeChanges(policy, currentTerms(period), after, options.locale),
    previousTerms: coverTerms(period),
    adjustment,
    chargedAmount: amount,
  }
  const billing =
    period.billing ??
    (() => {
      const endorsements = period.endorsements ?? []
      const originalPremium = endorsements[0]?.previousTerms.premium ?? period.premium
      const paidPremium = roundCurrency(
        originalPremium.total +
          endorsements.reduce(
            (total, previous) => total + (previous.chargedAmount ?? previous.adjustment),
            0,
          ),
      )
      return createBilling({
        premium: { ...originalPremium, total: paidPremium },
        frequency: 'annual',
        startDate: start,
        paidAt: start,
      })
    })()
  return {
    period,
    endorsement,
    amount,
    refundWithheld,
    adjusted: {
      ...changed,
      endorsements: [...(period.endorsements ?? []), endorsement],
      billing: adjustBilling(billing, amount, {
        id: `${period.startDate.slice(0, 10)}-${options.id}`,
        now: options.now,
        effectiveDate,
      }),
    },
  }
}

function adjustPeriods(
  policy: Policy,
  change: PolicyAdjustment,
  options: AdjustmentOptions,
): PeriodAdjustment[] {
  return affectedPeriods(policy, adjustmentEffectiveDate(options.now)).map((period) =>
    adjustPeriod(policy, period, change, options),
  )
}

/** What a valid change would do, without making it. */
export function previewAdjustment(
  policy: Policy,
  change: PolicyAdjustment,
  options: Omit<AdjustmentOptions, 'id'>,
): AdjustmentPreview {
  const results = adjustPeriods(policy, change, { ...options, id: 'preview' })
  const first = results[0]
  return {
    effectiveDate: first.endorsement.effectiveDate,
    changes: first.endorsement.changes,
    periods: results.map(({ period, adjusted, endorsement }) => ({
      startDate: period.startDate,
      endDate: period.endDate,
      effectiveDate: endorsement.effectiveDate,
      changes: endorsement.changes,
      before: termsSnapshot(period),
      after: termsSnapshot(adjusted),
    })),
    currentPremium: first.period.premium,
    newPremium: first.adjusted.premium,
    adjustment: roundCurrency(
      results.reduce((total, result) => total + result.endorsement.adjustment, 0),
    ),
    amount: roundCurrency(results.reduce((total, result) => total + result.amount, 0)),
    refundWithheld: results.some((result) => result.refundWithheld),
  }
}

/** Makes a valid change and records it on every period it affects. */
export function adjustPolicy(
  policy: Policy,
  change: PolicyAdjustment,
  options: AdjustmentOptions,
): Policy {
  const results = adjustPeriods(policy, change, options)
  return withPeriods(
    policy,
    policyPeriods(policy).map(
      (period) =>
        results.find((result) => result.period.startDate === period.startDate)?.adjusted ?? period,
    ),
  )
}
