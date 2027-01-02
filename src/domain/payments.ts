import { addMonths, MS_PER_DAY, startOfDay } from './dates'
import { formatCurrency } from './format'
import { policyPeriods, withPeriods } from './periods'
import { roundCurrency } from './rating'
import type {
  Billing,
  Instalment,
  PaymentFrequency,
  PaymentMethod,
  Policy,
  PolicyPeriod,
  PremiumBreakdown,
} from './types'

export const INSTALMENTS_PER_YEAR = 12
/** Days after its due date before an unpaid instalment counts as missed. */
export const PAYMENT_GRACE_DAYS = 7

export type InstalmentStatus = 'paid' | 'refunded' | 'upcoming' | 'due' | 'missed'

export const instalmentStatusLabels: Record<InstalmentStatus, string> = {
  paid: 'Paid',
  refunded: 'Refunded',
  upcoming: 'Upcoming',
  due: 'Due now',
  missed: 'Missed',
}

export const paymentFrequencyLabels: Record<PaymentFrequency, string> = {
  annual: 'Once a year',
  monthly: 'Monthly',
}

export function describePaymentMethod(method: PaymentMethod | undefined): string {
  if (!method) {
    return 'No payment method saved'
  }
  return `${method.type === 'card' ? 'Card' : 'Bank account'} ending ${method.lastFour}`
}

/** Only the last four digits are accepted, so a full card number is never stored. */
export function isPaymentMethod(method: PaymentMethod): boolean {
  return (
    (method.type === 'card' || method.type === 'bank_account') && /^\d{4}$/.test(method.lastFour)
  )
}

/**
 * The instalments for a period of cover. The first is paid when the policy is
 * bought or renewed; monthly instalments carry the loading in the premium.
 */
export function createBilling(options: {
  premium: PremiumBreakdown
  frequency: PaymentFrequency
  startDate: Date
  paidAt: Date
  method?: PaymentMethod
}): Billing {
  const { premium, frequency, startDate, paidAt, method } = options
  const key = startDate.toISOString().slice(0, 10)
  const count = frequency === 'monthly' ? INSTALMENTS_PER_YEAR : 1
  const instalments = Array.from({ length: count }, (_, index): Instalment => ({
    id: `${key}-${index + 1}`,
    description: frequency === 'monthly' ? `Instalment ${index + 1} of ${count}` : 'Annual premium',
    dueDate: addMonths(startDate, index).toISOString(),
    amount: frequency === 'monthly' ? premium.monthly : premium.total,
    ...(index === 0
      ? { paidAt: paidAt.toISOString(), ...(method ? { paidWith: method } : {}) }
      : {}),
  }))
  return { frequency, instalments }
}

export function instalmentStatus(instalment: Instalment, on: Date): InstalmentStatus {
  if (instalment.paidAt) {
    return instalment.amount < 0 ? 'refunded' : 'paid'
  }
  const overdue = (startOfDay(on) - startOfDay(new Date(instalment.dueDate))) / MS_PER_DAY
  if (overdue < 0) {
    return 'upcoming'
  }
  return overdue > PAYMENT_GRACE_DAYS ? 'missed' : 'due'
}

/** Every instalment on the policy, across all of its periods of cover. */
export function policyInstalments(policy: Policy): Instalment[] {
  return policyPeriods(policy).flatMap((period) => period.billing?.instalments ?? [])
}

/** Money paid less money returned. */
export function amountPaid(billing: Billing): number {
  return roundCurrency(
    billing.instalments.reduce(
      (total, instalment) => total + (instalment.paidAt ? instalment.amount : 0),
      0,
    ),
  )
}

/** How much more a period costs when it is paid monthly, as a multiplier. */
export function instalmentFactor(period: PolicyPeriod): number {
  return period.billing?.frequency === 'monthly' && period.premium.total > 0
    ? (period.premium.monthly * INSTALMENTS_PER_YEAR) / period.premium.total
    : 1
}

/** Marks an instalment as paid, or returns the same policy when it cannot be paid. */
export function payInstalment(policy: Policy, instalmentId: string, now: Date): Policy {
  const periods = policyPeriods(policy)
  const target = policyInstalments(policy).find((instalment) => instalment.id === instalmentId)
  if (!target || target.paidAt) {
    return policy
  }
  return withPeriods(
    policy,
    periods.map((period) =>
      period.billing?.instalments.includes(target)
        ? {
            ...period,
            billing: {
              ...period.billing,
              instalments: period.billing.instalments.map((instalment) =>
                instalment === target
                  ? {
                      ...instalment,
                      paidAt: now.toISOString(),
                      ...(policy.paymentMethod ? { paidWith: policy.paymentMethod } : {}),
                    }
                  : instalment,
              ),
            },
          }
        : period,
    ),
  )
}

/**
 * Applies a mid-term premium change to the instalments. A monthly payer sees it
 * spread over the instalments still to come; otherwise it is one payment or
 * refund. A reduction never takes an instalment below nothing: what is left is
 * refunded.
 */
export function adjustBilling(
  billing: Billing,
  adjustment: number,
  options: { id: string; now: Date; effectiveDate: Date },
): Billing {
  const { id, now, effectiveDate } = options
  const due = Math.round(adjustment * 100)
  if (due === 0) {
    return billing
  }
  const remaining =
    billing.frequency === 'monthly'
      ? billing.instalments.filter(
          (instalment) =>
            !instalment.paidAt &&
            startOfDay(new Date(instalment.dueDate)) >= startOfDay(effectiveDate),
        )
      : due < 0
        ? billing.instalments.filter(
            (instalment) =>
              !instalment.paidAt &&
              instalment.amount > 0 &&
              instalment.description === 'Mid-term change',
          )
        : []
  let left = due
  const changed = new Map<Instalment, Instalment>()
  remaining.forEach((instalment, index) => {
    const share = Math.trunc(left / (remaining.length - index))
    const pence = Math.max(0, Math.round(instalment.amount * 100) + share)
    left -= pence - Math.round(instalment.amount * 100)
    changed.set(instalment, { ...instalment, amount: pence / 100 })
  })
  while (left < 0) {
    const positive = remaining.filter(
      (instalment) => (changed.get(instalment)?.amount ?? instalment.amount) > 0,
    )
    if (positive.length === 0) {
      break
    }
    let redistributed = 0
    positive.forEach((instalment, index) => {
      const current = changed.get(instalment) ?? instalment
      const currentPence = Math.round(current.amount * 100)
      const pence = Math.max(0, currentPence + Math.trunc(left / (positive.length - index)))
      left -= pence - currentPence
      redistributed += pence - currentPence
      changed.set(instalment, { ...current, amount: pence / 100 })
    })
    if (redistributed === 0) {
      break
    }
  }
  const instalments = billing.instalments
    .map((instalment) => changed.get(instalment) ?? instalment)
    .filter((instalment) => instalment.paidAt || instalment.amount > 0)
  if (left !== 0) {
    instalments.push({
      id: `change-${id}`,
      description: left > 0 ? 'Mid-term change' : 'Refund for mid-term change',
      dueDate: effectiveDate.toISOString(),
      amount: left / 100,
      ...(left < 0 ? { paidAt: now.toISOString() } : {}),
    })
  }
  return { ...billing, instalments }
}

/** Ends a period's instalments when the policy is cancelled, recording what is still to settle. */
export function closeBilling(billing: Billing, balance: number, id: string, now: Date): Billing {
  const paid = billing.instalments.filter((instalment) => instalment.paidAt)
  if (balance === 0) {
    return { ...billing, instalments: paid }
  }
  const settlement: Instalment = {
    id: `cancel-${id}`,
    description: balance > 0 ? 'Balance for the cover used' : 'Cancellation refund',
    dueDate: now.toISOString(),
    amount: balance,
    ...(balance < 0 ? { paidAt: now.toISOString() } : {}),
  }
  return { ...billing, instalments: [...paid, settlement] }
}

/** Instalments that need the policyholder's attention, oldest first. */
export function outstandingInstalments(policy: Policy, on: Date): Instalment[] {
  return policyInstalments(policy).filter((instalment) =>
    ['due', 'missed'].includes(instalmentStatus(instalment, on)),
  )
}

export function describePaymentPlan(period: PolicyPeriod): string {
  const billing = period.billing
  if (!billing) return `${formatCurrency(period.premium.total)} a year`
  const regular = billing.instalments.filter((item) =>
    billing.frequency === 'monthly' ? /^Instalment \d+ of \d+$/.test(item.description) : item.description === 'Annual premium',
  )
  if (regular.length === 0) return 'No regular instalments'
  const amounts = regular.map((item) => item.amount)
  const min = Math.min(...amounts)
  const max = Math.max(...amounts)
  if (billing.frequency === 'monthly') {
    return min === max
      ? `${formatCurrency(min)} a month`
      : `${formatCurrency(min)}–${formatCurrency(max)} per instalment`
  }
  return `${formatCurrency(regular[0].amount)} a year${billing.instalments.length > regular.length ? ', plus changes' : ''}`
}

/** A payment method while the customer is still filling it in. */
export interface PaymentMethodDraft {
  type: PaymentMethod['type'] | ''
  lastFour: string
}

export const emptyPaymentMethod: PaymentMethodDraft = { type: '', lastFour: '' }
