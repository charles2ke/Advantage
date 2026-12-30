import {
  adjustmentPreviewsMatch,
  adjustPolicy,
  previewAdjustment,
  validateAdjustment,
  type AdjustmentPreview,
  type PolicyAdjustment,
} from '../domain/adjustments'
import {
  advanceClaim,
  canTransition,
  createClaim,
  validateClaimInput,
  type ClaimInput,
} from '../domain/claims'
import { getMarket } from '../domain/markets'
import { isPaymentMethod, payInstalment } from '../domain/payments'
import {
  cancellationBalance,
  cancelPolicy,
  countPoliciesInForce,
  isRenewable,
  issuePolicy,
  previewRenewal,
  renewPolicy,
  renewalPreviewsMatch,
  type RenewalPreview,
} from '../domain/policies'
import { createQuote, quoteStatus } from '../domain/rating'
import { defaultSettings, type PlatformSettings } from '../domain/settings'
import type {
  ClaimStatus,
  PaymentFrequency,
  PaymentMethod,
  Policy,
  QuoteInput,
} from '../domain/types'
import { policyByNumber } from './selectors'
import type { AppState } from './storage'

export type AppAction =
  | { type: 'quote/created'; id: string; input: QuoteInput; now: string }
  | {
      type: 'quote/accepted'
      id: string
      quoteId: string
      now: string
      frequency?: PaymentFrequency
      paymentMethod?: PaymentMethod
    }
  | { type: 'quote/discarded'; quoteId: string }
  | { type: 'policy/cancelled'; policyId: string; now: string; agreedBalance?: number }
  | {
      type: 'policy/renewed'
      policyId: string
      now: string
      /** Complete agreed preview, including monthly loading, payment frequency, dates and terms. */
      agreedPremium?: RenewalPreview
    }
  | {
      type: 'policy/adjusted'
      id: string
      policyId: string
      change: PolicyAdjustment
      now: string
      /** The full preview agreed to by the customer. */
      agreedPreview?: AdjustmentPreview
    }
  | { type: 'policy/payment-method-set'; policyId: string; method: PaymentMethod }
  | { type: 'payment/made'; policyId: string; instalmentId: string; now: string }
  | { type: 'notifications/dismissed'; ids: string[] }
  | { type: 'claim/created'; id: string; input: ClaimInput; now: string }
  | { type: 'claim/advanced'; claimId: string; status: ClaimStatus; note: string; now: string }
  | { type: 'settings/updated'; settings: PlatformSettings }
  | { type: 'settings/reset' }
  | { type: 'state/reset' }
  | { type: 'state/replaced'; state: AppState }

function isConverted(state: AppState, quoteReference: string): boolean {
  return state.policies.some((policy) => policy.quoteReference === quoteReference)
}

function replacePolicy(state: AppState, current: Policy, next: Policy): AppState {
  return {
    ...state,
    policies: state.policies.map((policy) => (policy === current ? next : policy)),
  }
}

/**
 * Pure reducer for the whole platform. Identifiers and timestamps are supplied
 * by the caller so that the reducer stays deterministic and easy to test.
 * Actions that the platform rules do not allow leave the state unchanged.
 */
export function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'quote/created': {
      const sequence = state.sequences.quote + 1
      const quote = createQuote(action.input, {
        id: action.id,
        sequence,
        now: new Date(action.now),
        settings: state.settings,
      })
      return {
        ...state,
        quotes: [quote, ...state.quotes],
        sequences: { ...state.sequences, quote: sequence },
      }
    }
    case 'quote/accepted': {
      const quote = state.quotes.find((candidate) => candidate.id === action.quoteId)
      const now = new Date(action.now)
      if (
        !quote ||
        isConverted(state, quote.reference) ||
        quoteStatus(quote, state.settings, now) !== 'open' ||
        (action.paymentMethod && !isPaymentMethod(action.paymentMethod))
      ) {
        return state
      }
      const sequence = state.sequences.policy + 1
      const policy = issuePolicy(quote, {
        id: action.id,
        sequence,
        startDate: now,
        frequency: action.frequency,
        paymentMethod: action.paymentMethod,
      })
      return {
        ...state,
        policies: [policy, ...state.policies],
        sequences: { ...state.sequences, policy: sequence },
      }
    }
    case 'quote/discarded': {
      const quote = state.quotes.find((candidate) => candidate.id === action.quoteId)
      // A quote that became a policy is kept as the record of what was bought.
      if (!quote || isConverted(state, quote.reference)) {
        return state
      }
      return { ...state, quotes: state.quotes.filter((candidate) => candidate !== quote) }
    }
    case 'policy/cancelled': {
      const policy = state.policies.find((candidate) => candidate.id === action.policyId)
      const now = new Date(action.now)
      if (
        !policy ||
        policy.status === 'cancelled' ||
        (action.agreedBalance !== undefined &&
          action.agreedBalance !== cancellationBalance(policy, now, state.claims))
      ) {
        return state
      }
      return replacePolicy(
        state,
        policy,
        cancelPolicy(policy, now, state.claims, action.agreedBalance),
      )
    }
    case 'policy/renewed': {
      const policy = state.policies.find((candidate) => candidate.id === action.policyId)
      const now = new Date(action.now)
      if (!policy || !isRenewable(policy, now)) {
        return state
      }
      const currentPreview = previewRenewal(policy, {
        on: now,
        settings: state.settings,
        existingPolicies: countPoliciesInForce(state.policies, now, policy.id),
      })
      if (
        action.agreedPremium &&
        !renewalPreviewsMatch(action.agreedPremium, currentPreview)
      ) {
        return state
      }
      return replacePolicy(state, policy, renewPolicy(policy, now, currentPreview.premium))
    }
    case 'policy/adjusted': {
      const policy = state.policies.find((candidate) => candidate.id === action.policyId)
      const now = new Date(action.now)
      if (
        !policy ||
        validateAdjustment(
          policy,
          action.change,
          now,
          state.claims,
          state.settings,
          undefined,
          countPoliciesInForce(state.policies, now, policy.id),
        ).length > 0
      ) {
        return state
      }
      const locale = getMarket(state.settings.market).locale
      if (
        action.agreedPreview &&
        !adjustmentPreviewsMatch(
          action.agreedPreview,
          previewAdjustment(policy, action.change, {
            now,
            settings: state.settings,
            claims: state.claims,
            existingPolicies: countPoliciesInForce(state.policies, now, policy.id),
            locale,
          }),
        )
      ) {
        return state
      }
      return replacePolicy(
        state,
        policy,
        adjustPolicy(policy, action.change, {
          id: action.id,
          now,
          settings: state.settings,
          claims: state.claims,
          existingPolicies: countPoliciesInForce(state.policies, now, policy.id),
          locale,
        }),
      )
    }
    case 'policy/payment-method-set': {
      const policy = state.policies.find((candidate) => candidate.id === action.policyId)
      if (!policy || !isPaymentMethod(action.method)) {
        return state
      }
      return replacePolicy(state, policy, { ...policy, paymentMethod: action.method })
    }
    case 'payment/made': {
      const policy = state.policies.find((candidate) => candidate.id === action.policyId)
      if (!policy) {
        return state
      }
      const paid = payInstalment(policy, action.instalmentId, new Date(action.now))
      return paid === policy ? state : replacePolicy(state, policy, paid)
    }
    case 'notifications/dismissed': {
      const dismissed = new Set(state.dismissedNotifications)
      const previousSize = dismissed.size
      for (const id of action.ids) dismissed.add(id)
      return dismissed.size === previousSize
        ? state
        : {
            ...state,
            dismissedNotifications: [...dismissed],
          }
    }
    case 'claim/created': {
      const policy = policyByNumber(state, action.input.policyNumber)
      const now = new Date(action.now)
      if (!policy || validateClaimInput(action.input, policy, now, state.claims).length > 0) {
        return state
      }
      const sequence = state.sequences.claim + 1
      const claim = createClaim(action.input, policy, { id: action.id, sequence, now })
      return {
        ...state,
        claims: [claim, ...state.claims],
        sequences: { ...state.sequences, claim: sequence },
      }
    }
    case 'claim/advanced': {
      const claim = state.claims.find((candidate) => candidate.id === action.claimId)
      if (!claim || !canTransition(claim.status, action.status)) {
        return state
      }
      const policy = policyByNumber(state, claim.policyNumber)
      const advanced = advanceClaim(claim, action.status, action.note, new Date(action.now), policy)
      return {
        ...state,
        claims: state.claims.map((candidate) => (candidate === claim ? advanced : candidate)),
      }
    }
    case 'settings/updated': {
      return { ...state, settings: action.settings }
    }
    case 'settings/reset': {
      return { ...state, settings: defaultSettings }
    }
    case 'state/reset': {
      return {
        settings: state.settings,
        quotes: [],
        policies: [],
        claims: [],
        sequences: { quote: 0, policy: 0, claim: 0 },
        dismissedNotifications: [],
      }
    }
    case 'state/replaced': {
      return action.state
    }
    default:
      return state
  }
}
