import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useEvidence } from './EvidenceContext'
import { LeaveGuardContext } from './leaveGuard'
import {
  ClaimReconciliationContext,
  PendingEvidenceContext,
  ResolveUncertainClaimContext,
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
  const reconciledClaims = useContext(ClaimReconciliationContext)
  const resolveUncertainClaim = useContext(ResolveUncertainClaimContext)
  const [scoped, setScoped] = useState<ScopedEvidence>(() => emptyScope(scope))
  const active = useRef({ scope, pending: [] as PendingEvidence[], saving: new Set<string>(), replacing: false })
  const autoDiscardAttempted = useRef(new Set<string>())
  const registerLeaveGuard = useContext(LeaveGuardContext)
  const visible = scoped.scope === scope ? scoped : emptyScope(scope)
  const { pending, discarded, acknowledged } = visible

  useLayoutEffect(() => {
    if (active.current.scope !== scope) {
      active.current = { scope, pending: [], saving: new Set(), replacing: false }
      autoDiscardAttempted.current.clear()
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

  const beginDataReplacement = useCallback(() => {
    const bucket = active.current
    if (bucket.scope !== scope || bucket.replacing || bucket.pending.length > 0) return null
    bucket.replacing = true
    return () => { bucket.replacing = false }
  }, [scope])

  const isDataReplacementInProgress = useCallback(
    () => active.current.scope === scope && active.current.replacing,
    [scope],
  )

  const save = useCallback((claimId: string, files: PendingEvidenceFile[], claim?: Promise<void>, draft?: PendingClaimDraft) => {
    const bucket = active.current
    if (bucket.scope !== scope) throw new Error('The account changed before the files could be saved.')
    if (bucket.replacing) throw new Error('Wait for the data replacement to finish before submitting a claim.')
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

  const discard = useCallback(async (claimId: string) => {
    const bucket = active.current
    if (bucket.scope !== scope || bucket.saving.has(claimId)) return
    const item = bucket.pending.find((candidate) => candidate.claimId === claimId)
    if (!item) return
    bucket.saving.add(claimId)
    bucket.pending = bucket.pending.map((candidate) =>
      candidate.claimId === claimId ? { ...candidate, saving: true } : candidate,
    )
    setScoped((current) =>
      active.current === bucket && current.scope === scope
        ? { ...current, pending: bucket.pending }
        : current,
    )
    let claimExists = item.acknowledged || item.failure === 'file'
    try {
      if (item.failure === 'claim') {
        const resolution = await resolveUncertainClaim(claimId)
        if (resolution === null) {
          if (active.current !== bucket) return
          bucket.saving.delete(claimId)
          bucket.pending = bucket.pending.map((candidate) =>
            candidate.claimId === claimId
              ? { ...candidate, saving: false, discardRequested: true }
              : candidate,
          )
          setScoped((current) =>
            active.current === bucket && current.scope === scope
              ? { ...current, pending: bucket.pending }
              : current,
          )
          return
        }
        claimExists = resolution
      }
      if (claimExists && evidence.discard) {
        await Promise.all(
          item.files.map(({ attachment }) => evidence.discard!(claimId, attachment)),
        )
      }
      if (active.current !== bucket) return
      bucket.saving.delete(claimId)
      bucket.pending = bucket.pending.filter((candidate) => candidate.claimId !== claimId)
      setScoped((current) =>
        active.current === bucket && current.scope === scope
          ? {
              ...current,
              pending: bucket.pending,
              discarded: [...current.discarded, claimId],
            }
          : current,
      )
    } catch {
      if (active.current !== bucket) return
      bucket.saving.delete(claimId)
      bucket.pending = bucket.pending.map((candidate) =>
        candidate.claimId === claimId
          ? {
              ...candidate,
              saving: false,
              failure: claimExists ? 'file' : 'claim',
              acknowledged: claimExists,
              discardRequested: true,
            }
          : candidate,
      )
      setScoped((current) =>
        active.current === bucket && current.scope === scope
          ? { ...current, pending: bucket.pending }
          : current,
      )
    }
  }, [evidence, resolveUncertainClaim, scope])

  useEffect(() => {
    for (const item of pending) {
      if (item.discardRequested && reconciledClaims.includes(item.claimId)) {
        if (!autoDiscardAttempted.current.has(item.claimId)) {
          autoDiscardAttempted.current.add(item.claimId)
          void discard(item.claimId)
        }
      } else if (item.failure === 'claim' && reconciledClaims.includes(item.claimId)) {
        save(item.claimId, item.files, Promise.resolve(), item.draft)
      }
    }
  }, [discard, pending, reconciledClaims, save])

  const value = useMemo(
    () => ({ pending, discarded, acknowledged, beginDataReplacement, isDataReplacementInProgress, save, discard }),
    [pending, discarded, acknowledged, beginDataReplacement, isDataReplacementInProgress, save, discard],
  )
  return <PendingEvidenceContext.Provider value={value}>{children}</PendingEvidenceContext.Provider>
}
