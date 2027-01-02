import { createContext, useContext } from 'react'
import type { ClaimAttachment } from '../domain/types'

export const ClaimReconciliationContext = createContext<readonly string[]>([])
export const ResolveUncertainClaimContext = createContext<(claimId: string) => Promise<boolean | null>>(
  async () => false,
)

export interface PendingEvidenceFile {
  attachment: ClaimAttachment
  file: File | undefined
}

export interface PendingClaimDraft {
  policyNumber: string
  incidentDate: string
  description: string
  amountClaimed: string
}

export interface PendingEvidence {
  claimId: string
  files: PendingEvidenceFile[]
  saving: boolean
  failure: 'claim' | 'file' | null
  acknowledged: boolean
  discardRequested?: boolean
  draft?: PendingClaimDraft
}

export interface PendingEvidenceContextValue {
  pending: PendingEvidence[]
  discarded: string[]
  acknowledged: string[]
  beginDataReplacement: () => (() => void) | null
  isDataReplacementInProgress: () => boolean
  save: (
    claimId: string,
    files: PendingEvidenceFile[],
    claim?: Promise<void>,
    draft?: PendingClaimDraft,
  ) => void
  discard: (claimId: string) => Promise<void>
}

export const PendingEvidenceContext = createContext<PendingEvidenceContextValue>({
  pending: [],
  discarded: [],
  acknowledged: [],
  beginDataReplacement: () => () => undefined,
  isDataReplacementInProgress: () => false,
  save: () => {
    throw new Error('Pending evidence is unavailable.')
  },
  discard: async () => undefined,
})

export function usePendingEvidence(): PendingEvidenceContextValue {
  return useContext(PendingEvidenceContext)
}
