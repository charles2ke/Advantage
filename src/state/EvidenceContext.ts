import { createContext, useContext } from 'react'
import type { ClaimAttachment } from '../domain/types'

/** Where the photos and documents added to claims are kept. */
export interface EvidenceContextValue {
  save: (claimId: string, attachment: ClaimAttachment, file: Blob) => Promise<void>
  discard?: (claimId: string, attachment: ClaimAttachment) => Promise<void>
  /** Resolves to null when the file is not kept, so only its details are known. */
  read: (claimId: string, attachment: ClaimAttachment) => Promise<Blob | null>
  /** Deletes the files of every claim that is not in the list. */
  keepOnly: (ids: string[]) => Promise<void>
}

const notReady = () => Promise.reject(new Error('Files cannot be kept.'))

export const EvidenceContext = createContext<EvidenceContextValue>({
  save: notReady,
  discard: async () => undefined,
  read: async () => null,
  keepOnly: async () => undefined,
})

export function useEvidence(): EvidenceContextValue {
  return useContext(EvidenceContext)
}
