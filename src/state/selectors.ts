import { countPoliciesInForce, rateRenewal } from '../domain/policies'
import { notificationsOn, type Notification } from '../domain/notifications'
import type { Applicant, Claim, Policy, PremiumBreakdown, Quote } from '../domain/types'
import type { AppState } from './storage'

/**
 * The premium for the next term of a policy, priced with the current settings
 * and the loyalty discount for the holder's other policies in force.
 */
export function renewalPremium(state: AppState, policy: Policy, on: Date): PremiumBreakdown {
  return rateRenewal(policy, {
    on,
    settings: state.settings,
    existingPolicies: countPoliciesInForce(state.policies, on, policy.id),
  })
}

/** The most recent applicant details on this device, used to prefill a new quote. */
export function savedApplicant(state: AppState): Applicant | undefined {
  return state.quotes[0]?.input.applicant ?? state.policies[0]?.holder
}

const policiesByNumber = new WeakMap<Policy[], Map<string, Policy>>()
const policiesByQuote = new WeakMap<Policy[], Map<string, Policy>>()
const claimsByPolicy = new WeakMap<Claim[], Map<string, Claim[]>>()

/**
 * Builds an index once per list and reuses it until the list changes. The
 * reducer replaces a list whenever it changes it, so an index is never stale.
 */
function indexed<T, V>(
  cache: WeakMap<T[], Map<string, V>>,
  items: T[],
  build: (items: T[]) => Map<string, V>,
): Map<string, V> {
  let index = cache.get(items)
  if (!index) {
    index = build(items)
    cache.set(items, index)
  }
  return index
}

function uniqueBy<T>(key: (item: T) => string): (items: T[]) => Map<string, T> {
  return (items) => {
    const index = new Map<string, T>()
    for (const item of items) {
      // Keep the first match, as a linear search would.
      if (!index.has(key(item))) {
        index.set(key(item), item)
      }
    }
    return index
  }
}

/** The policy with this number, found without searching every policy. */
export function policyByNumber(state: AppState, policyNumber: string): Policy | undefined {
  return indexed(policiesByNumber, state.policies, uniqueBy((policy) => policy.policyNumber)).get(
    policyNumber,
  )
}

/** The policy bought from the quote with this reference, if it has been bought. */
export function policyForQuote(state: AppState, quoteReference: string): Policy | undefined {
  return indexed(policiesByQuote, state.policies, uniqueBy((policy) => policy.quoteReference)).get(
    quoteReference,
  )
}

/** The claims made against a policy, in the order they are stored. */
export function claimsForPolicy(state: AppState, policyNumber: string): Claim[] {
  const index = indexed(claimsByPolicy, state.claims, (claims) => {
    const groups = new Map<string, Claim[]>()
    for (const claim of claims) {
      const group = groups.get(claim.policyNumber)
      if (group) {
        group.push(claim)
      } else {
        groups.set(claim.policyNumber, [claim])
      }
    }
    return groups
  })
  return index.get(policyNumber) ?? []
}

/** Quotes that have not been bought. */
export function savedQuotes(state: AppState): Quote[] {
  return state.quotes.filter((quote) => !policyForQuote(state, quote.reference))
}

/** What the customer should know about and has not dismissed. */
export function activeNotifications(state: AppState, on: Date): Notification[] {
  const dismissed = new Set(state.dismissedNotifications)
  return notificationsOn(state, on).filter((notification) => !dismissed.has(notification.id))
}
