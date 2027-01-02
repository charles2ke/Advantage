import { useCallback, useMemo, useState, type ReactNode } from 'react'
import type { ClaimDraft } from '../domain/assistant'
import { ClaimDraftContext } from './claimDraft'
import { PendingEvidenceProvider } from './PendingEvidenceProvider'

/** Keeps an assistant claim draft inside the mounted provider tree and account scope. */
export function ClaimDraftScopeProvider({ scope, pendingScope = scope, children }: { scope: string; pendingScope?: string; children: ReactNode }) {
  const [scoped, setScoped] = useState<{ scope: string; draft: ClaimDraft | null }>({
    scope,
    draft: null,
  })
  if (scoped.scope !== scope) {
    setScoped({ scope, draft: null })
  }
  const setDraft = useCallback((draft: ClaimDraft | null) => {
    setScoped((current) => current.scope === scope ? { scope, draft } : current)
  }, [scope])
  const value = useMemo(
    () => ({ scope, draft: scoped.scope === scope ? scoped.draft : null, setDraft }),
    [scope, scoped, setDraft],
  )

  return (
    <ClaimDraftContext.Provider value={value}>
      <PendingEvidenceProvider scope={pendingScope}>{children}</PendingEvidenceProvider>
    </ClaimDraftContext.Provider>
  )
}
