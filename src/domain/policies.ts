import { getProduct } from './catalog'
import { claimsInPeriod } from './claims'
import { addMonths, daysBetween } from './dates'
import { amountPaid, closeBilling, createBilling, INSTALMENTS_PER_YEAR } from './payments'
import { latestPeriod, policyPeriods, withPeriods } from './periods'
import { ratePremium, roundCurrency } from './rating'
import type { PlatformSettings } from './settings'
import type {
  Claim,
  PaymentFrequency,
  PaymentMethod,
  Policy,
  PolicyPeriod,
  PolicyStatus,
  PremiumBreakdown,
  Quote,
} from './types'

export const POLICY_TERM_MONTHS = 12
/** Renewal opens this many days before the policy expires. */
export const RENEWAL_WINDOW_DAYS = 30

export const policyStatusLabels: Record<PolicyStatus, string> = {
  active: 'Active',
  lapsed: 'Lapsed',
  cancelled: 'Cancelled',
}

function pad(value: number, length: number): string {
  return value.toString().padStart(length, '0')
}

export function policyNumber(productId: string, sequence: number): string {
  return `ADV-${productId.toUpperCase()}-${pad(sequence, 6)}`
}

export { addMonths }

/** Converts an accepted quote into an active policy. */
export function issuePolicy(
  quote: Quote,
  options: {
    id: string
    sequence: number
    startDate?: Date
    frequency?: PaymentFrequency
    paymentMethod?: PaymentMethod
  },
): Policy {
  const startDate = options.startDate ?? new Date()
  const endDate = addMonths(startDate, POLICY_TERM_MONTHS)

  return {
    id: options.id,
    policyNumber: policyNumber(quote.productId, options.sequence),
    productId: quote.productId,
    status: 'active',
    holder: quote.input.applicant,
    sumInsured: quote.input.sumInsured,
    excess: quote.input.excess,
    coverageIds: [...quote.input.coverageIds],
    riskAnswers: { ...quote.input.riskAnswers },
    ...(quote.input.additionalPeople ? { additionalPeople: quote.input.additionalPeople } : {}),
    premium: quote.premium,
    billing: createBilling({
      premium: quote.premium,
      frequency: options.frequency ?? 'annual',
      startDate,
      paidAt: startDate,
      method: options.paymentMethod,
    }),
    ...(options.paymentMethod ? { paymentMethod: options.paymentMethod } : {}),
    startDate: startDate.toISOString(),
    endDate: endDate.toISOString(),
    quoteReference: quote.reference,
  }
}

export function policyStatusOn(policy: Policy, on: Date): PolicyStatus {
  if (policy.status === 'cancelled') {
    return 'cancelled'
  }
  return new Date(policy.endDate).getTime() <= on.getTime() ? 'lapsed' : 'active'
}

/**
 * Renewal opens in the 30 days before expiry and stays open afterwards, so a
 * lapsed policy can still be reinstated by the policyholder.
 */
export function isRenewable(policy: Policy, on: Date, withinDays = RENEWAL_WINDOW_DAYS): boolean {
  if (policy.status === 'cancelled') {
    return false
  }
  const millisecondsUntilExpiry = new Date(policy.endDate).getTime() - on.getTime()
  return millisecondsUntilExpiry <= withinDays * 24 * 60 * 60 * 1000
}

/** The next term starts when the current one ends, or straight away if the policy has lapsed. */
export function renewalStartDate(policy: Policy, on: Date): Date {
  return new Date(policy.endDate).getTime() > on.getTime() ? new Date(policy.endDate) : on
}

/**
 * Prices the next term of a policy with the current settings, the holder's age
 * when the new term starts and the number of other policies they hold. The
 * current premium is kept when the stored risk answers are incomplete, for
 * example on a policy saved by an older version of the platform.
 */
export function rateRenewal(
  policy: Policy,
  options: { on: Date; settings: PlatformSettings; existingPolicies: number },
): PremiumBreakdown {
  const product = getProduct(policy.productId)
  const fullyAnswered = product.riskFactors.every((factor) =>
    factor.options.some((option) => option.value === policy.riskAnswers[factor.id]),
  )
  if (!fullyAnswered) {
    return policy.premium
  }
  return ratePremium(
    {
      productId: policy.productId,
      applicant: policy.holder,
      sumInsured: policy.sumInsured,
      excess: policy.excess,
      coverageIds: policy.coverageIds,
      riskAnswers: policy.riskAnswers,
      existingPolicies: options.existingPolicies,
      additionalPeople: policy.additionalPeople,
    },
    renewalStartDate(policy, options.on),
    options.settings,
  )
}

export interface RenewalPreview {
  premium: PremiumBreakdown
  previewedAt: string
  lapsed: boolean
  startDate: string
  endDate: string
  paymentFrequency: PaymentFrequency
  terms: Pick<
    Policy,
    | 'productId'
    | 'holder'
    | 'sumInsured'
    | 'excess'
    | 'coverageIds'
    | 'riskAnswers'
    | 'additionalPeople'
  >
}

/** The exact premium, dates and insured terms that a renewal confirmation agrees to. */
export function previewRenewal(
  policy: Policy,
  options: { on: Date; settings: PlatformSettings; existingPolicies: number },
): RenewalPreview {
  const startDate = renewalStartDate(policy, options.on)
  const endDate = addMonths(startDate, POLICY_TERM_MONTHS)
  return {
    premium: rateRenewal(policy, options),
    previewedAt: options.on.toISOString(),
    lapsed: new Date(policy.endDate).getTime() <= options.on.getTime(),
    startDate: startDate.toISOString(),
    endDate: endDate.toISOString(),
    paymentFrequency: policy.billing?.frequency ?? 'annual',
    terms: {
      productId: policy.productId,
      holder: { ...policy.holder },
      sumInsured: policy.sumInsured,
      excess: policy.excess,
      coverageIds: [...policy.coverageIds],
      riskAnswers: { ...policy.riskAnswers },
      ...(policy.additionalPeople
        ? { additionalPeople: policy.additionalPeople.map((person) => ({ ...person })) }
        : {}),
    },
  }
}

/** Compares confirmed terms, treating lapsed start times as the displayed calendar day. */
export function renewalPreviewsMatch(agreed: RenewalPreview, current: RenewalPreview): boolean {
  const sameDates = agreed.lapsed
    ? agreed.startDate.slice(0, 10) === current.startDate.slice(0, 10) &&
      agreed.endDate.slice(0, 10) === current.endDate.slice(0, 10)
    : agreed.startDate === current.startDate && agreed.endDate === current.endDate
  return (
    agreed.lapsed === current.lapsed &&
    sameDates &&
    agreed.paymentFrequency === current.paymentFrequency &&
    sameJsonValue(agreed.premium, current.premium) &&
    sameJsonValue(agreed.terms, current.terms)
  )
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

/** Starts the next period of cover, keeping the one before it so its claims can still be made. */
export function renewPolicy(
  policy: Policy,
  on: Date = new Date(),
  premium: PremiumBreakdown = policy.premium,
): Policy {
  const startDate = renewalStartDate(policy, on)
  const { endorsements: _endorsements, ...renewed } = policy
  return {
    ...renewed,
    status: 'active',
    previousPeriods: [...(policy.previousPeriods ?? []), latestPeriod(policy)],
    premium,
    billing: createBilling({
      premium,
      frequency: policy.billing?.frequency ?? 'annual',
      startDate,
      paidAt: on,
      method: policy.paymentMethod,
    }),
    startDate: startDate.toISOString(),
    endDate: addMonths(startDate, POLICY_TERM_MONTHS).toISOString(),
  }
}

/** The premium for some days, on the terms in force on each day, optionally including monthly loading. */
export function premiumBetween(period: PolicyPeriod, from: Date, to: Date, loaded = false): number {
  const start = new Date(period.startDate)
  const termDays = daysBetween(start, new Date(period.endDate))
  if (termDays <= 0) {
    return 0
  }
  const day = (date: Date) => Math.min(Math.max(daysBetween(start, date), 0), termDays)
  const first = day(from)
  const last = day(to)
  const endorsements = period.endorsements ?? []
  let total = 0
  let segmentStart = 0
  for (let index = 0; index <= endorsements.length; index += 1) {
    const terms = endorsements[index]?.previousTerms ?? period
    const segmentEnd = endorsements[index]
      ? day(new Date(endorsements[index].effectiveDate))
      : termDays
    const days = Math.min(segmentEnd, last) - Math.max(segmentStart, first)
    if (days > 0) {
      const annual = loaded ? terms.premium.monthly * INSTALMENTS_PER_YEAR : terms.premium.total
      total += (annual * days) / termDays
    }
    segmentStart = segmentEnd
  }
  return total
}

/** Periods with days still to run, which are the only ones a cancellation affects. */
function openPeriods(policy: Policy, on: Date): PolicyPeriod[] {
  return policyPeriods(policy).filter((period) => new Date(period.endDate) > on)
}

function periodCancellationBalance(
  policy: Policy,
  period: PolicyPeriod,
  on: Date,
  claims: Claim[],
): number {
  const end = new Date(period.endDate)
  const premium = roundCurrency(premiumBetween(period, new Date(period.startDate), end))
  const claimed = claimsInPeriod(policy, period, claims).length > 0
  const earned = roundCurrency(
    claimed
      ? period.billing
        ? period.billing.instalments.reduce((total, instalment) => total + instalment.amount, 0)
        : premium
      : premiumBetween(
          period,
          new Date(period.startDate),
          on,
          period.billing?.frequency === 'monthly',
        ),
  )
  // Policies saved before instalments were recorded were paid for when they were bought.
  const paid = period.billing ? amountPaid(period.billing) : premium
  // Money already owed for a claimed period is still owed, but it is never paid back.
  return roundCurrency(claimed ? Math.max(0, earned - paid) : earned - paid) + 0
}

/**
 * What the policyholder is owed (negative) or owes (positive) if the policy is
 * cancelled. Each period still running or yet to start is calculated on its own:
 * the unused days are returned pro rata, so a period that has not started is
 * returned in full. A claim in a period, unless it was declined, uses up the
 * premium for that period.
 */
export function cancellationBalance(policy: Policy, on: Date, claims: Claim[] = []): number {
  if (policy.status === 'cancelled') {
    return 0
  }
  const balance = openPeriods(policy, on).reduce(
    (total, period) => total + periodCancellationBalance(policy, period, on, claims),
    0,
  )
  // Adding zero turns -0 into 0.
  return roundCurrency(balance) + 0
}

/** Premium returned when a policy is cancelled. */
export function cancellationRefund(
  policy: Policy,
  on: Date = new Date(),
  claims: Claim[] = [],
): number {
  return Math.max(0, -cancellationBalance(policy, on, claims))
}

export function cancelPolicy(
  policy: Policy,
  on: Date = new Date(),
  claims: Claim[] = [],
  agreedBalance?: number,
): Policy {
  if (policy.status === 'cancelled') {
    return policy
  }
  const balance = agreedBalance ?? cancellationBalance(policy, on, claims)
  const allPeriods = policyPeriods(policy)
  const balances = allPeriods.map((period) =>
    new Date(period.endDate) > on
      ? Math.round(periodCancellationBalance(policy, period, on, claims) * 100)
      : 0,
  )
  let credits = -balances.reduce((total, value) => total + Math.min(value, 0), 0)
  let debts = balances.reduce((total, value) => total + Math.max(value, 0), 0)
  const periods = allPeriods.map((period, index) => {
    let settlement = balances[index]
    if (settlement > 0) {
      const offset = Math.min(settlement, credits)
      settlement -= offset
      credits -= offset
    } else if (settlement < 0) {
      const offset = Math.min(-settlement, debts)
      settlement += offset
      debts -= offset
    }
    return period.billing && new Date(period.endDate) > on
      ? {
          ...period,
          billing: closeBilling(
            period.billing,
            settlement / 100,
            period.startDate.slice(0, 10),
            on,
          ),
        }
      : period
  })
  return {
    ...withPeriods(policy, periods),
    status: 'cancelled',
    cancelledAt: on.toISOString(),
    refund: Math.max(0, -balance),
  }
}

/** Policies in force on the given date, used for the loyalty discount. */
export function countPoliciesInForce(
  policies: Policy[],
  on: Date,
  excludePolicyId?: string,
): number {
  return policies.filter(
    (policy) => policy.id !== excludePolicyId && policyStatusOn(policy, on) === 'active',
  ).length
}

export type PolicyFilterStatus = PolicyStatus | 'all'

export interface PolicyFilter {
  /** Free text matched against the policy number, product, policyholder and postcode. */
  query: string
  status: PolicyFilterStatus
}

export function filterPolicies(policies: Policy[], filter: PolicyFilter, on: Date): Policy[] {
  const query = filter.query.trim().toLowerCase()
  return policies.filter((policy) => {
    if (filter.status !== 'all' && policyStatusOn(policy, on) !== filter.status) {
      return false
    }
    if (!query) {
      return true
    }
    return [
      policy.policyNumber,
      policy.quoteReference,
      getProduct(policy.productId).name,
      policy.holder.fullName,
      policy.holder.postcode,
    ].some((value) => value.toLowerCase().includes(query))
  })
}
