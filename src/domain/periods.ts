import { startOfDay } from './dates'
import type { CoverTerms, Policy, PolicyPeriod } from './types'

/** The latest period of cover, on its own. */
export function latestPeriod(policy: Policy): PolicyPeriod {
  return {
    ...coverTerms(policy),
    startDate: policy.startDate,
    endDate: policy.endDate,
    ...(policy.endorsements ? { endorsements: policy.endorsements } : {}),
    ...(policy.billing ? { billing: policy.billing } : {}),
  }
}

/** Every period of cover the policy has had, oldest first. */
export function policyPeriods(policy: Policy): PolicyPeriod[] {
  return [...(policy.previousPeriods ?? []), latestPeriod(policy)]
}

/** Puts changed periods back on the policy they came from. */
export function withPeriods(policy: Policy, periods: PolicyPeriod[]): Policy {
  const latest = periods[periods.length - 1]
  const previous = periods.slice(0, -1)
  return { ...policy, ...latest, ...(previous.length > 0 ? { previousPeriods: previous } : {}) }
}

export function coverTerms(terms: CoverTerms): CoverTerms {
  return {
    holder: terms.holder,
    sumInsured: terms.sumInsured,
    excess: terms.excess,
    coverageIds: terms.coverageIds,
    riskAnswers: terms.riskAnswers,
    ...(terms.additionalPeople ? { additionalPeople: terms.additionalPeople } : {}),
    premium: terms.premium,
  }
}

/** Whether the date falls in the period. The day a period ends belongs to the next one. */
export function periodIncludes(period: PolicyPeriod, date: Date): boolean {
  const day = startOfDay(date)
  return day >= startOfDay(new Date(period.startDate)) && day < startOfDay(new Date(period.endDate))
}

export function periodOn(policy: Policy, date: Date): PolicyPeriod | undefined {
  return policyPeriods(policy).find((period) => periodIncludes(period, date))
}

/** The period in force at an instant; claims use the separate day-based lookup. */
export function periodAt(policy: Policy, instant: Date): PolicyPeriod | undefined {
  const time = instant.getTime()
  return policyPeriods(policy).find(
    (period) => time >= new Date(period.startDate).getTime() && time < new Date(period.endDate).getTime(),
  )
}

/** The terms in force on a date, before any change that took effect after it. */
export function termsOn(period: PolicyPeriod, date: Date): CoverTerms {
  const day = startOfDay(date)
  const next = period.endorsements?.find(
    (endorsement) => startOfDay(new Date(endorsement.effectiveDate)) > day,
  )
  return next ? next.previousTerms : period
}
