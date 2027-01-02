import { createContext, useContext } from 'react'
import type { ClaimDraft } from '../domain/assistant'

export interface ClaimDraftContextValue {
  scope: string
  draft: ClaimDraft | null
  setDraft: (next: ClaimDraft | null) => void
}

export const ClaimDraftContext = createContext<ClaimDraftContextValue>({
  scope: '',
  draft: null,
  setDraft: () => undefined,
})

export function useClaimDraft(): ClaimDraftContextValue {
  return useContext(ClaimDraftContext)
}
