import { startOfDay } from './dates'
import { formatCurrency } from './format'
import { periodIncludes, periodOn, policyPeriods, termsOn } from './periods'
import type { Claim, ClaimAttachment, ClaimStatus, Policy, PolicyPeriod } from './types'

export interface ClaimInput {
  policyNumber: string
  incidentDate: string
  description: string
  amountClaimed: number
  /** Photos and documents supporting the claim. */
  attachments?: ClaimAttachment[]
}

export const MAX_CLAIM_ATTACHMENTS = 10
/** Largest photo or document that can be added to a claim, in bytes. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

/** Problems with the photos and documents added to a claim. */
export function validateAttachments(attachments: ClaimAttachment[]): string[] {
  const errors: string[] = []
  if (attachments.length > MAX_CLAIM_ATTACHMENTS) {
    errors.push(`Add no more than ${MAX_CLAIM_ATTACHMENTS} photos or documents.`)
  }
  for (const attachment of attachments) {
    if (attachment.size > MAX_ATTACHMENT_BYTES) {
      errors.push(`${attachment.name} is larger than 10 MB.`)
    }
  }
  return errors
}

export const claimStatusLabels: Record<ClaimStatus, string> = {
  submitted: 'Submitted',
  in_review: 'In review',
  approved: 'Approved',
  declined: 'Declined',
  settled: 'Settled',
}

/** Allowed status transitions for a claim, keyed by current status. */
export const claimTransitions: Record<ClaimStatus, ClaimStatus[]> = {
  submitted: ['in_review', 'declined'],
  in_review: ['approved', 'declined'],
  approved: ['settled'],
  declined: [],
  settled: [],
}

function pad(value: number, length: number): string {
  return value.toString().padStart(length, '0')
}

export function claimReference(sequence: number): string {
  return `CLM-${pad(sequence, 6)}`
}

/** Claims on the policy for incidents in one period of cover, leaving out declined ones. */
export function claimsInPeriod(policy: Policy, period: PolicyPeriod, claims: Claim[]): Claim[] {
  return claims.filter(
    (claim) =>
      claim.policyNumber === policy.policyNumber &&
      claim.status !== 'declined' &&
      periodIncludes(period, new Date(claim.incidentDate)),
  )
}

/**
 * How much of the sum insured is still available for an incident on this date.
 * Every claim in the same period of cover shares the sum insured.
 */
export function remainingSumInsured(
  policy: Policy,
  claims: Claim[],
  incident: Date = new Date(policy.startDate),
): number {
  const period = periodOn(policy, incident)
  if (!period) {
    return 0
  }
  const claimed = claimsInPeriod(policy, period, claims).reduce(
    (total, claim) => total + claim.amountClaimed,
    0,
  )
  return Math.max(0, termsOn(period, incident).sumInsured - claimed)
}

export function validateClaimInput(
  input: ClaimInput,
  policy: Policy | undefined,
  now: Date = new Date(),
  existingClaims: Claim[] = [],
  locale?: string,
): string[] {
  const errors: string[] = []

  if (!policy) {
    errors.push('Select the policy the claim relates to.')
  } else if (policy.status === 'cancelled') {
    errors.push('This policy has been cancelled and cannot be claimed against.')
  }

  const incident = new Date(input.incidentDate)
  const periods = policy ? policyPeriods(policy) : []
  const period = policy ? periodOn(policy, incident) : undefined
  if (!input.incidentDate || Number.isNaN(incident.getTime())) {
    errors.push('Enter the date of the incident.')
  } else if (startOfDay(incident) > startOfDay(now)) {
    errors.push('The incident date cannot be in the future.')
  } else if (policy && startOfDay(incident) < startOfDay(new Date(periods[0].startDate))) {
    errors.push('The incident happened before the policy started.')
  } else if (policy && startOfDay(incident) >= startOfDay(new Date(policy.endDate))) {
    errors.push('The incident happened after the policy ended.')
  } else if (policy && !period) {
    errors.push('The incident happened between two periods of cover, when the policy had lapsed.')
  }

  if (input.description.trim().length < 20) {
    errors.push('Describe what happened in at least 20 characters.')
  }

  if (!Number.isFinite(input.amountClaimed) || input.amountClaimed <= 0) {
    errors.push('Enter the amount you are claiming.')
  } else if (
    policy &&
    input.amountClaimed > (period ? termsOn(period, incident) : policy).sumInsured
  ) {
    errors.push('The amount claimed cannot exceed the sum insured.')
  } else if (policy && period) {
    const remaining = remainingSumInsured(policy, existingClaims, incident)
    if (input.amountClaimed > remaining) {
      errors.push(
        remaining === 0
          ? 'Earlier claims have used up the sum insured for this period of cover.'
          : `Earlier claims have used part of the sum insured, so you can claim up to ${formatCurrency(remaining, locale)} for this period of cover.`,
      )
    }
  }

  errors.push(...validateAttachments(input.attachments ?? []))

  return errors
}

export function createClaim(
  input: ClaimInput,
  policy: Policy,
  options: { id: string; sequence: number; now?: Date },
): Claim {
  const now = options.now ?? new Date()
  return {
    id: options.id,
    reference: claimReference(options.sequence),
    policyNumber: policy.policyNumber,
    productId: policy.productId,
    incidentDate: input.incidentDate,
    description: input.description.trim(),
    amountClaimed: input.amountClaimed,
    status: 'submitted',
    createdAt: now.toISOString(),
    timeline: [
      {
        status: 'submitted',
        note: 'Claim received. A handler will be assigned within one working day.',
        at: now.toISOString(),
      },
    ],
    ...(input.attachments?.length
      ? {
          attachments: input.attachments.map(({ id, name, type, size }) => ({
            ...(id ? { id } : {}),
            name,
            type,
            size,
          })),
        }
      : {}),
  }
}

export function canTransition(from: ClaimStatus, to: ClaimStatus): boolean {
  return claimTransitions[from].includes(to)
}

/**
 * Moves a claim on to its next status and records the step on the timeline.
 * When the claim is settled against its policy, the amount paid is recorded.
 */
export function advanceClaim(
  claim: Claim,
  to: ClaimStatus,
  note: string,
  now: Date = new Date(),
  policy?: Policy,
): Claim {
  if (!canTransition(claim.status, to)) {
    throw new Error(`A ${claimStatusLabels[claim.status]} claim cannot move to ${claimStatusLabels[to]}.`)
  }
  const advanced: Claim = {
    ...claim,
    status: to,
    timeline: [...claim.timeline, { status: to, note, at: now.toISOString() }],
  }
  return to === 'settled' && policy
    ? { ...advanced, settledAmount: settlementAmount(claim, policy) }
    : advanced
}

/**
 * The amount the customer receives once the excess is deducted, on the terms in
 * force on the day of the incident. The latest terms are used when that period
 * of cover was not kept, as on policies renewed by older versions.
 */
export function settlementAmount(claim: Claim, policy: Policy): number {
  const incident = new Date(claim.incidentDate)
  const period = periodOn(policy, incident)
  const terms = period ? termsOn(period, incident) : policy
  return Math.max(0, Math.min(claim.amountClaimed, terms.sumInsured) - terms.excess)
}

/** A claim is open while it can still move on to another status. */
export function isClaimOpen(claim: Claim): boolean {
  return claimTransitions[claim.status].length > 0
}

export type ClaimFilter = 'all' | 'open' | 'settled' | 'declined'

export const claimFilterLabels: Record<ClaimFilter, string> = {
  all: 'All claims',
  open: 'Open',
  settled: 'Settled',
  declined: 'Declined',
}

export function matchesClaimFilter(claim: Claim, filter: ClaimFilter): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'open':
      return isClaimOpen(claim)
    default:
      return claim.status === filter
  }
}
