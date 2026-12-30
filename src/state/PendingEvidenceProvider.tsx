import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useEvidence } from './EvidenceContext'
import { LeaveGuardContext } from './leaveGuard'
import {
  PendingEvidenceContext,
  type PendingEvidence,
  type PendingEvidenceFile,
  type PendingClaimDraft,
} from './pendingEvidence'

interface ScopedEvidence {
  scope: string
  pending: PendingEvidence[]
  discarded: string[]
  acknowledged: string[]
}

function emptyScope(scope: string): ScopedEvidence {
  return { scope, pending: [], discarded: [], acknowledged: [] }
}

export function PendingEvidenceProvider({ scope, children }: { scope: string; children: ReactNode }) {
  const evidence = useEvidence()
  const [scoped, setScoped] = useState<ScopedEvidence>(() => emptyScope(scope))
  const active = useRef({ scope, pending: [] as PendingEvidence[], saving: new Set<string>() })
  const registerLeaveGuard = useContext(LeaveGuardContext)
  const visible = scoped.scope === scope ? scoped : emptyScope(scope)
  const { pending, discarded, acknowledged } = visible

  useLayoutEffect(() => {
    if (active.current.scope !== scope) {
      active.current = { scope, pending: [], saving: new Set() }
      setScoped(emptyScope(scope))
    }
  }, [scope])

  useLayoutEffect(
    () => registerLeaveGuard(() => active.current.scope === scope && active.current.pending.length > 0),
    [registerLeaveGuard, scope],
  )

  useEffect(() => {
    if (pending.length === 0) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [pending.length])

  const save = useCallback((claimId: string, files: PendingEvidenceFile[], claim?: Promise<void>, draft?: PendingClaimDraft) => {
    const bucket = active.current
    if (bucket.scope !== scope) throw new Error('The account changed before the files could be saved.')
    if (bucket.saving.has(claimId)) return
    bucket.saving.add(claimId)
    bucket.pending = [
      ...bucket.pending.filter((item) => item.claimId !== claimId),
      { claimId, files, saving: true, failure: null, acknowledged: !claim, draft },
    ]
    setScoped((current) =>
      active.current === bucket && current.scope === scope
        ? { ...current, pending: bucket.pending }
        : current,
    )
    const finish = (failed: PendingEvidenceFile[], failure: 'claim' | 'file' | null) => {
      if (active.current !== bucket) return
      bucket.saving.delete(claimId)
      bucket.pending = [
        ...bucket.pending.filter((item) => item.claimId !== claimId),
        ...(failure ? [{ claimId, files: failed, saving: false, failure, acknowledged: failure !== 'claim', draft }] : []),
      ]
      setScoped((current) =>
        active.current === bucket && current.scope === scope
          ? { ...current, pending: bucket.pending }
          : current,
      )
    }
    const upload = () => {
      if (active.current !== bucket) return
      bucket.pending = bucket.pending.map((item) =>
        item.claimId === claimId ? { ...item, acknowledged: true, draft: undefined } : item,
      )
      setScoped((current) =>
        active.current === bucket && current.scope === scope
          ? {
              ...current,
              pending: bucket.pending,
              acknowledged: claim ? [...current.acknowledged, claimId] : current.acknowledged,
            }
          : current,
      )
      // Start every save together so they all enter the session queue before sign-out.
      const saves = files.map(async (item) => {
        try {
          if (!item.file) throw new Error('The file is gone.')
          await evidence.save(claimId, item.attachment, item.file)
          return null
        } catch {
          return item
        }
      })
      void Promise.all(saves).then((results) => {
        const failed = results.filter((item): item is PendingEvidenceFile => item !== null)
        finish(failed, failed.length ? 'file' : null)
      })
    }
    if (claim) {
      void claim.then(upload, () => finish(files, 'claim'))
    } else {
      upload()
    }
  }, [evidence, scope])

  const discard = useCallback((claimId: string) => {
    const bucket = active.current
    if (bucket.scope !== scope || bucket.saving.has(claimId)) return
    bucket.pending = bucket.pending.filter((item) => item.claimId !== claimId)
    setScoped((current) =>
      active.current === bucket && current.scope === scope
        ? {
            ...current,
            pending: bucket.pending,
            discarded: [...current.discarded, claimId],
          }
        : current,
    )
  }, [scope])

  const value = useMemo(
    () => ({ pending, discarded, acknowledged, save, discard }),
    [pending, discarded, acknowledged, save, discard],
  )
  return <PendingEvidenceContext.Provider value={value}>{children}</PendingEvidenceContext.Provider>
}
