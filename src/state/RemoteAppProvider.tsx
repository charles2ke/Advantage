import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { getMarket } from '../domain/markets'
import { setFormatLocale } from '../domain/format'
import { AppContext, type AppContextValue } from './AppContext'
import { appReducer, type AppAction } from './appReducer'
import { EvidenceContext, type EvidenceContextValue } from './EvidenceContext'
import { ClaimDraftScopeProvider } from './ClaimDraftScopeProvider'
import {
  downloadEvidence,
  fetchState,
  RemoteError,
  requestForAction,
  sendAction,
  uploadEvidence,
  type RemoteSession,
} from './remote'
import { emptyState, type AppState } from './storage'

interface RemoteAppProviderProps {
  session: RemoteSession
  /** Requests run one after another, in the order the changes were made. */
  runInOrder: (request: () => Promise<void>) => Promise<void>
  /** Called when the server no longer accepts the session. */
  onExpired: () => void
  onSignOut: () => void
  onProblem: (problem: string) => void
  children: ReactNode
}

/**
 * Supplies the signed-in customer's records from an API server. Changes are shown at once,
 * using the same rules as the server, then replaced by the server's own answer.
 */
export function RemoteAppProvider({
  session,
  runInOrder,
  onExpired,
  onSignOut,
  onProblem,
  children,
}: RemoteAppProviderProps) {
  const [state, setState] = useState<AppState | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  // What is on screen, and what the server last said.
  const shown = useRef<AppState | null>(null)
  const confirmed = useRef<AppState | null>(null)
  const waiting = useRef(0)
  /** Counts the changes made, to recognise answers that are out of date. */
  const changes = useRef(0)

  const show = useCallback((next: AppState) => {
    shown.current = next
    setState(next)
  }, [])

  const report = useCallback(
    (error: unknown) => {
      if (error instanceof RemoteError && error.status === 401) {
        onExpired()
      } else {
        onProblem(error instanceof Error ? error.message : 'Something went wrong. Try again.')
      }
    },
    [onExpired, onProblem],
  )

  /** Runs a request after those before it, then takes over the server's records. */
  const enqueue = useCallback(
    (
      request: () => Promise<void>,
      { refreshAfter = true }: { refreshAfter?: boolean } = {},
    ): Promise<void> => {
      if (refreshAfter) {
        waiting.current += 1
        changes.current += 1
      }
      return runInOrder(async () => {
        let failed = false
        try {
          await request()
        } catch (error) {
          failed = true
          throw error
        } finally {
          let refreshed = false
          if (refreshAfter) {
            try {
              confirmed.current = await fetchState(session)
              refreshed = true
            } catch {
              // The next request, or returning to the page, tries again.
            }
            waiting.current -= 1
            // A refused change is taken back; one that was kept stays even if the refresh failed.
            if (waiting.current === 0 && confirmed.current && (refreshed || failed)) {
              show(confirmed.current)
            }
          }
        }
      })
    },
    [runInOrder, session, show],
  )

  /** Brings in changes made elsewhere, such as a claim an operator has settled. */
  const refresh = useCallback(async () => {
    if (waiting.current > 0) {
      return
    }
    const version = changes.current
    try {
      const next = await fetchState(session)
      // An answer from before a change made meanwhile would take that change off the screen.
      if (version === changes.current) {
        confirmed.current = next
        show(next)
        setLoadError(null)
      }
    } catch (error) {
      if (error instanceof RemoteError && error.status === 401) {
        onExpired()
      } else if (!shown.current) {
        setLoadError(error instanceof Error ? error.message : 'The records could not be read.')
      }
    }
  }, [onExpired, session, show])

  useEffect(() => {
    function onVisible() {
      if (document.visibilityState === 'visible') {
        void refresh()
      }
    }
    onVisible()
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [attempt, refresh])

  const dispatch = useCallback(
    (action: AppAction) => {
      const before = shown.current
      if (!before) {
        return
      }
      const policyNumber = (id: string) => {
        const byId = (policy: { id: string }) => policy.id === id
        return (confirmed.current?.policies.find(byId) ?? before.policies.find(byId))?.policyNumber ?? id
      }
      if (!requestForAction(action, policyNumber)) {
        return
      }
      const after = appReducer(before, action)
      if (after === before) {
        return
      }
      // A remote quote is not shown until the server has priced and saved it. This also keeps
      // the purchase action unavailable until the authoritative quote is in the app state.
      if (action.type !== 'quote/created') {
        show(after)
      }
      const claimed =
        action.type === 'claim/created'
          ? before.policies.find((policy) => policy.policyNumber === action.input.policyNumber)
          : undefined
      enqueue(async () => {
        const settled: AppAction =
          action.type === 'claim/created' && claimed
            ? { ...action, input: { ...action.input, policyNumber: policyNumber(claimed.id) } }
            : action
        await sendAction(session, requestForAction(settled, policyNumber)!)
      }).catch(report)
    },
    [enqueue, report, session, show],
  )

  const appValue = useMemo<AppContextValue>(
    () => ({ state: state ?? emptyState, dispatch, saveFailed: false, replaceAndSave: async () => false }),
    [dispatch, state],
  )

  const evidenceValue = useMemo<EvidenceContextValue>(
    () => ({
      // Queued, so that the claim is on the server before its files.
      save: (claimId, { id }, file) =>
        id
          ? enqueue(() => uploadEvidence(session, claimId, id, file), { refreshAfter: false })
          : Promise.reject(new Error('This file has no identifier.')),
      read: (claimId, attachment) => downloadEvidence(session, claimId, attachment),
      // The server looks after its own files.
      keepOnly: async () => undefined,
    }),
    [enqueue, session],
  )

  if (!state) {
    return (
      <LoadingRecords
        error={loadError}
        onRetry={() => setAttempt((count) => count + 1)}
        onSignOut={onSignOut}
      />
    )
  }

  setFormatLocale(getMarket(state.settings.market).locale)

  return (
    <AppContext.Provider value={appValue}>
      <EvidenceContext.Provider value={evidenceValue}>
        <ClaimDraftScopeProvider scope={`remote:${session.url}:${session.token}`}>
          {children}
        </ClaimDraftScopeProvider>
      </EvidenceContext.Provider>
    </AppContext.Provider>
  )
}

function LoadingRecords({
  error,
  onRetry,
  onSignOut,
}: {
  error: string | null
  onRetry: () => void
  onSignOut: () => void
}) {
  return (
    <main className="page">
      <h1>Your online account</h1>
      {error ? (
        <>
          <div className="alert alert--error" role="alert">
            {error}
          </div>
          <div className="button-row">
            <button type="button" className="button" onClick={onRetry}>
              Try again
            </button>
            <button type="button" className="button button--secondary" onClick={onSignOut}>
              Sign out
            </button>
          </div>
        </>
      ) : (
        <p role="status">Loading your records…</p>
      )}
    </main>
  )
}
