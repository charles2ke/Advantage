import { claimStatusLabels } from './claims'
import { getProduct } from './catalog'
import { MS_PER_DAY } from './dates'
import { formatCurrency, formatDate } from './format'
import { instalmentStatus, policyInstalments } from './payments'
import { isRenewable, policyStatusOn } from './policies'
import { quoteStatus } from './rating'
import type { PlatformSettings } from './settings'
import type { Claim, Policy, Quote } from './types'

/** A saved quote is mentioned this many days before it expires. */
export const QUOTE_REMINDER_DAYS = 7
/** A lapsed policy stops being mentioned after this many days. */
export const LAPSE_REMINDER_DAYS = 90

export type NotificationKind =
  | 'quote-expiring'
  | 'renewal-open'
  | 'policy-lapsed'
  | 'payment-due'
  | 'payment-missed'
  | 'claim-updated'

export interface Notification {
  /** Names the event, so a dismissed notification stays dismissed but the next event is new. */
  id: string
  kind: NotificationKind
  title: string
  message: string
  /** When the event happened, or will happen. */
  at: string
  /** Page of the app that deals with it. */
  path: string
  /** Address of the customer it concerns. */
  email: string
}

export interface NotificationSource {
  settings: PlatformSettings
  quotes: Quote[]
  policies: Policy[]
  claims: Claim[]
}

/** What the customer should know about today, worked out from their records alone. */
export function notificationsOn(
  source: NotificationSource,
  on: Date,
  locale?: string,
): Notification[] {
  const { settings, quotes, policies, claims } = source
  const notifications: Notification[] = []
  const bought = new Set(policies.map((policy) => policy.quoteReference))

  for (const quote of quotes) {
    const left = new Date(quote.expiresAt).getTime() - on.getTime()
    if (
      !bought.has(quote.reference) &&
      quoteStatus(quote, settings, on) === 'open' &&
      left <= QUOTE_REMINDER_DAYS * MS_PER_DAY
    ) {
      notifications.push({
        id: `quote-expiring:${quote.id}`,
        kind: 'quote-expiring',
        title: 'A saved quote is about to expire',
        message: `${quote.reference} for ${formatCurrency(quote.premium.total, locale)} can be bought until ${formatDate(quote.expiresAt, locale)}.`,
        at: quote.expiresAt,
        path: '/policies',
        email: quote.input.applicant.email,
      })
    }
  }

  for (const policy of policies) {
    const name = `${getProduct(policy.productId).name} policy ${policy.policyNumber}`
    const email = policy.holder.email
    const status = policyStatusOn(policy, on)
    if (status === 'active' && isRenewable(policy, on)) {
      notifications.push({
        id: `renewal-open:${policy.id}:${policy.endDate}`,
        kind: 'renewal-open',
        title: 'A policy is ready to renew',
        message: `${name} ends on ${formatDate(policy.endDate, locale)}. Renew it to stay covered.`,
        at: policy.endDate,
        path: '/policies',
        email,
      })
    } else if (
      status === 'lapsed' &&
      on.getTime() - new Date(policy.endDate).getTime() <= LAPSE_REMINDER_DAYS * MS_PER_DAY
    ) {
      notifications.push({
        id: `policy-lapsed:${policy.id}:${policy.endDate}`,
        kind: 'policy-lapsed',
        title: 'A policy has lapsed',
        message: `${name} ended on ${formatDate(policy.endDate, locale)}, so you are not covered. You can still renew it.`,
        at: policy.endDate,
        path: '/policies',
        email,
      })
    }
    for (const instalment of policyInstalments(policy)) {
      const payment = instalmentStatus(instalment, on)
      if (payment === 'due' || payment === 'missed') {
        notifications.push({
          id: `payment-${payment}:${policy.id}:${instalment.id}`,
          kind: payment === 'due' ? 'payment-due' : 'payment-missed',
          title: payment === 'due' ? 'A payment is due' : 'A payment was missed',
          message: `${instalment.description} of ${formatCurrency(instalment.amount, locale)} for ${name} was due on ${formatDate(instalment.dueDate, locale)}.`,
          at: instalment.dueDate,
          path: `/payments?policy=${encodeURIComponent(policy.policyNumber)}`,
          email,
        })
      }
    }
  }

  for (const claim of claims) {
    const latest = claim.timeline[claim.timeline.length - 1]
    if (latest && claim.status !== 'submitted') {
      notifications.push({
        id: `claim-updated:${claim.id}:${claim.status}`,
        kind: 'claim-updated',
        title: `A claim is now ${claimStatusLabels[claim.status].toLowerCase()}`,
        message: `${claim.reference}: ${latest.note}`,
        at: latest.at,
        path: '/claims',
        email: policies.find((policy) => policy.policyNumber === claim.policyNumber)?.holder.email ?? '',
      })
    }
  }

  return notifications.sort((a, b) => b.at.localeCompare(a.at))
}
