import type { ClaimDraft } from '../domain/assistant'

/** A claim the assistant has collected, held in memory until the claim form picks it up. */
let draft: ClaimDraft | null = null

export function setClaimDraft(next: ClaimDraft | null): void {
  draft = next
}

export function claimDraft(): ClaimDraft | null {
  return draft
}
