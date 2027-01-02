import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { getMarket } from '../domain/markets'
import { setFormatLocale } from '../domain/format'
import { AppContext, type AppContextValue } from './AppContext'
import { appReducer, type AppAction } from './appReducer'
import { EvidenceContext, type EvidenceContextValue } from './EvidenceContext'
import { ClaimDraftScopeProvider } from './ClaimDraftScopeProvider'
import { ClaimReconciliationContext, ResolveUncertainClaimContext } from './pendingEvidence'
import {
  downloadEvidence,
  discardEvidence,
  fetchState,
  RemoteError,
  requestForAction,
  sendAction,
  uploadEvidence,
  type RemoteSession,
} from './remote'
import { emptyState, type AppState } from './storage'

function uncertainClaimMatches(
  action: Extract<AppAction, { type: 'claim/created' }>,
  claim: AppState['claims'][number],
): boolean {
  if (
    claim.id !== action.id ||
    claim.policyNumber !== action.input.policyNumber ||
    claim.incidentDate !== action.input.incidentDate ||
    claim.description !== action.input.description.trim() ||
    claim.amountClaimed !== action.input.amountClaimed
  ) {
    return false
  }
  const expected = action.input.attachments ?? []
  const actual = claim.attachments ?? []
  if (actual.length !== expected.length) return false
  return expected.every((attachment, index) => {
    const saved = actual[index]
    return !!saved &&
      saved.id === attachment.id &&
      saved.name === attachment.name &&
      saved.type === attachment.type &&
      saved.size === attachment.size
  })
}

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

function canReplayAcknowledged(action: AppAction | undefined): boolean {
  if (!action) {
    return false
  }
  return (
    action.type === 'quote/discarded' ||
    action.type === 'policy/payment-method-set' ||
    action.type === 'notifications/dismissed'
  )
}

function isAmbiguousWriteError(error: unknown): error is RemoteError {
  return (
    error instanceof RemoteError &&
    (error.status === 0 ||
      error.status === 408 ||
      (error.status >= 500 && error.status < 600))
  )
}

function acknowledgedActionIsPresent(state: AppState, action: AppAction): boolean {
  switch (action.type) {
    case 'quote/discarded':
      return !state.quotes.some((quote) => quote.id === action.quoteId)
    case 'policy/payment-method-set':
      return (
        JSON.stringify(state.policies.find((policy) => policy.id === action.policyId)?.paymentMethod) ===
        JSON.stringify(action.method)
      )
    case 'notifications/dismissed':
      return action.ids.every((id) => state.dismissedNotifications.includes(id))
    default:
      return true
  }
}

/**
 * Supplies the signed-in customer's records from an API server. Changes are shown at once,
 * using the same rules as the server when safe; server-derived changes wait for the refreshed
 * answer so locally guessed IDs and rated data are never treated as authoritative.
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
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [reconciledClaims, setReconciledClaims] = useState<string[]>([])
  const uncertainClaims = useRef(new Map<string, Extract<AppAction, { type: 'claim/created' }>>())
  // Token renewal must not reset drafts or pending files for this mounted account.
  const [scope] = useState(() => `remote:${session.url}:${session.token}`)
  const activeToken = useRef(session.token)
  useLayoutEffect(() => {
    activeToken.current = session.token
  }, [session.token])
  // What is on screen, and what the server last said.
  const shown = useRef<AppState | null>(null)
  const confirmed = useRef<AppState | null>(null)
  // The latest server-confirmed checkpoint plus only writes the server acknowledged.
  const acknowledgedState = useRef<AppState | null>(null)
  const acknowledgedActions = useRef<AppAction[]>([])
  const pendingQuotes = useRef(new Set<string>())
  const authorityPending = useRef(false)
  const hasAcknowledgedWrite = useRef(false)
  const waiting = useRef(0)
  /** Counts the changes made, to recognise answers that are out of date. */
  const changes = useRef(0)

  const show = useCallback((next: AppState) => {
    shown.current = next
    setState(next)
  }, [])

  const reconcileClaims = useCallback((next: AppState) => {
    const matched: string[] = []
    for (const [id, action] of uncertainClaims.current) {
      if (next.claims.some((claim) => uncertainClaimMatches(action, claim))) {
        uncertainClaims.current.delete(id)
        matched.push(id)
      }
    }
    if (matched.length) setReconciledClaims((current) => [...current, ...matched])
  }, [])

  const resolveUncertainClaim = useCallback(async (id: string): Promise<boolean | null> => {
    if (reconciledClaims.includes(id)) return true
    const action = uncertainClaims.current.get(id)
    if (!action) return false

    const next = await fetchState(session)
    if (activeToken.current !== session.token) {
      throw new Error('The account changed before the claim could be checked.')
    }

    const exists = next.claims.some((claim) => uncertainClaimMatches(action, claim))
    if (!exists) return null
    reconcileClaims(next)
    return true
  }, [reconcileClaims, reconciledClaims, session])

  const report = useCallback(
    (error: unknown, preserveEditor = false) => {
      if (error instanceof RemoteError && error.status === 401) {
        if (preserveEditor) {
          onProblem('Your online session has ended. Sign in again on the account page to continue.')
        } else {
          onExpired()
        }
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
      {
        refreshAfter = true,
        action,
      }: { refreshAfter?: boolean; action?: AppAction } = {},
    ): Promise<void> => {
      if (refreshAfter) {
        waiting.current += 1
        changes.current += 1
      }
      return runInOrder(async () => {
        let failed = false
        let completed = false
        let requestError: unknown = null
        let reconciledClaim = false
        try {
          await request()
          completed = true
        } catch (error) {
          failed = true
          requestError = error
        } finally {
          let refreshed = false
          let adoptFetchedState = false
          if (refreshAfter) {
            if (completed && action) {
              hasAcknowledgedWrite.current = true
              if (action.type === 'quote/created') {
                pendingQuotes.current.add(action.id)
                authorityPending.current = true
              } else if (canReplayAcknowledged(action)) {
                const checkpoint =
                  acknowledgedState.current ?? confirmed.current ?? shown.current
                if (checkpoint) {
                  acknowledgedActions.current = acknowledgedActions.current.filter(
                    (previous) =>
                      acknowledgedActionIsPresent(checkpoint, previous) &&
                      !(
                        action.type === 'policy/payment-method-set' &&
                        previous.type === 'policy/payment-method-set' &&
                        previous.policyId === action.policyId
                      ),
                  )
                }
                acknowledgedActions.current.push(action)
                if (checkpoint) {
                  const accepted = appReducer(checkpoint, action)
                  if (accepted !== checkpoint) {
                    acknowledgedState.current = accepted
                  }
                }
              } else {
                authorityPending.current = true
              }
            }
            let next: AppState | null = null
            try {
              next = await fetchState(session)
              refreshed = true
              if (
                failed &&
                isAmbiguousWriteError(requestError) &&
                action?.type === 'claim/created' &&
                next?.claims.some((claim) => uncertainClaimMatches(action, claim))
              ) {
                reconciledClaim = true
                completed = true
                failed = false
                confirmed.current = next
                acknowledgedState.current = next
                authorityPending.current = false
                setRefreshError(null)
                adoptFetchedState = true
              }
              if (completed && next) {
                for (const id of pendingQuotes.current) {
                  if (next.quotes.some((quote) => quote.id === id)) {
                    pendingQuotes.current.delete(id)
                  }
                }
                const includesAcknowledgedActions = acknowledgedActions.current.every((savedAction) =>
                  acknowledgedActionIsPresent(next!, savedAction),
                )
                if (pendingQuotes.current.size === 0 && includesAcknowledgedActions) {
                  acknowledgedActions.current = []
                  confirmed.current = next
                  acknowledgedState.current = next
                  authorityPending.current = false
                  setRefreshError(null)
                  adoptFetchedState = true
                } else {
                  if (pendingQuotes.current.size > 0) {
                    authorityPending.current = true
                    setRefreshError(
                      'The server saved your quote, but its priced details could not be loaded. Try again.',
                    )
                  } else {
                    setRefreshError(
                      'Your change was saved, but the refreshed records did not include all saved changes. They have been kept on screen. Try again.',
                    )
                  }
                }
              } else if (failed && next && pendingQuotes.current.size === 0) {
                const includesAcknowledgedActions = acknowledgedActions.current.every((savedAction) =>
                  acknowledgedActionIsPresent(next!, savedAction),
                )
                if (!hasAcknowledgedWrite.current && includesAcknowledgedActions) {
                  confirmed.current = next
                  acknowledgedState.current = next
                  authorityPending.current = false
                  setRefreshError(null)
                  adoptFetchedState = true
                } else {
                  setRefreshError(
                    'The change was rejected. Earlier saved changes were kept because the refreshed records did not confirm them. Try refreshing again.',
                  )
                }
              }
            } catch (error) {
              if (
                completed &&
                (!action || (action.type !== 'quote/created' && !canReplayAcknowledged(action)))
              ) {
                authorityPending.current = true
              }
              const detail =
                error instanceof Error ? error.message : 'The records could not be refreshed.'
              const message = completed
                ? action?.type === 'quote/created'
                  ? `The server saved your quote, but its priced details could not be loaded. Try again. ${detail}`
                  : canReplayAcknowledged(action)
                    ? `Your change was saved, but the latest records could not be loaded. Try again. ${detail}`
                    : `Your change was saved, but the latest records could not be loaded. Actions are paused until refresh succeeds. Try again. ${detail}`
                : detail
              setRefreshError(message)
            }
            waiting.current -= 1
            if (adoptFetchedState && next) reconcileClaims(next)
            if (waiting.current === 0) {
              if (adoptFetchedState && refreshed && next && pendingQuotes.current.size === 0) {
                show(next)
              } else if (acknowledgedState.current) {
                show(acknowledgedState.current)
              } else if (confirmed.current && failed) {
                show(confirmed.current)
              }
            }
          }
        }
        if (
          failed &&
          isAmbiguousWriteError(requestError) &&
          action?.type === 'claim/created'
        ) {
          uncertainClaims.current.set(action.id, action)
        }
        if (requestError && !reconciledClaim) {
          throw requestError
        }
      })
    },
    [reconcileClaims, runInOrder, session, show],
  )

  /** Brings in changes made elsewhere, such as a claim an operator has settled. */
  const refresh = useCallback(async (): Promise<boolean> => {
    if (waiting.current > 0) {
      return false
    }
    const version = changes.current
    try {
      const next = await fetchState(session)
      if (activeToken.current !== session.token) return false
      // An answer from before a change made meanwhile would take that change off the screen.
      if (version === changes.current) {
        for (const id of pendingQuotes.current) {
          if (next.quotes.some((quote) => quote.id === id)) {
            pendingQuotes.current.delete(id)
          }
        }
        if (pendingQuotes.current.size === 0) {
          acknowledgedActions.current = []
          confirmed.current = next
          acknowledgedState.current = next
          authorityPending.current = false
          reconcileClaims(next)
          show(next)
          setRefreshError(null)
          setLoadError(null)
          return true
        }
        authorityPending.current = true
        setRefreshError(
          'The server saved your quote, but its priced details could not be loaded. Try again.',
        )
        if (acknowledgedState.current) {
          show(acknowledgedState.current)
        }
        return false
      }
      return false
    } catch (error) {
      if (activeToken.current !== session.token) return false
      if (error instanceof RemoteError && error.status === 401) {
        onExpired()
      } else {
        const detail = error instanceof Error ? error.message : 'The records could not be read.'
        const message = authorityPending.current
          ? `A change was saved, but the latest records could not be loaded. Actions are paused until refresh succeeds. Try again. ${detail}`
          : detail
        setRefreshError(message)
        if (!shown.current) {
          setLoadError(message)
        }
      }
      return false
    }
  }, [onExpired, reconcileClaims, session, show])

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

  const enqueueAction = useCallback(
    (action: AppAction): Promise<void> | undefined => {
      if (authorityPending.current) {
        return undefined
      }
      if (waiting.current > 0 && action.type !== 'notifications/dismissed') {
        return undefined
      }
      const before = shown.current
      if (!before) {
        return undefined
      }
      const policyNumber = (id: string) => {
        const byId = (policy: { id: string }) => policy.id === id
        return (confirmed.current?.policies.find(byId) ?? before.policies.find(byId))?.policyNumber ?? id
      }
      if (!requestForAction(action, policyNumber)) {
        return undefined
      }
      const after = appReducer(before, action)
      // Renewal, cancellation, and adjustment acceptance use the server's records and clock.
      if (
        after === before &&
        action.type !== 'policy/renewed' &&
        action.type !== 'policy/cancelled' &&
        action.type !== 'policy/adjusted'
      ) {
        return undefined
      }
      // A remote quote is not shown until the server has priced and saved it. This also keeps
      // the purchase action unavailable until the authoritative quote is in the app state.
      if (after !== before && canReplayAcknowledged(action)) {
        show(after)
      }
      const claimed =
        action.type === 'claim/created'
          ? before.policies.find((policy) => policy.policyNumber === action.input.policyNumber)
          : undefined
      return enqueue(async () => {
        const settled: AppAction =
          action.type === 'claim/created' && claimed
            ? { ...action, input: { ...action.input, policyNumber: policyNumber(claimed.id) } }
            : action
        await sendAction(session, requestForAction(settled, policyNumber)!)
      }, { action })
    },
    [enqueue, session, show],
  )

  const dispatchAndWait = useCallback(
    (action: AppAction) => {
      const pending = enqueueAction(action)
      if (!pending) {
        return Promise.reject(
          new Error('This change was not submitted. Refresh your records and try again.'),
        )
      }
      return pending.catch((error: unknown) => {
        report(error, true)
        throw error
      })
    },
    [enqueueAction, report],
  )

  const dispatch = useCallback(
    (action: AppAction) => {
      const pending = enqueueAction(action)
      if (pending) {
        void pending.catch(report)
      } else {
        onProblem('This change was not submitted. Refresh your records and try again.')
      }
    },
    [enqueueAction, onProblem, report],
  )

  const appValue = useMemo<AppContextValue>(
    () => ({
      state: state ?? emptyState,
      dispatch,
      dispatchAndWait,
      refreshError,
      retryRefresh: refresh,
      saveFailed: false,
      replaceAndSave: async () => false,
    }),
    [dispatch, dispatchAndWait, refresh, refreshError, state],
  )

  const evidenceValue = useMemo<EvidenceContextValue>(
    () => ({
      // Queued, so that the claim is on the server before its files.
      save: (claimId, { id }, file) =>
        id
          ? enqueue(() => uploadEvidence(session, claimId, id, file), { refreshAfter: false })
          : Promise.reject(new Error('This file has no identifier.')),
      discard: (claimId, { id }) =>
        id
          ? enqueue(() => discardEvidence(session, claimId, id), { refreshAfter: true })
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
        <ClaimReconciliationContext.Provider value={reconciledClaims}>
          <ResolveUncertainClaimContext.Provider value={resolveUncertainClaim}>
            <ClaimDraftScopeProvider scope={scope}>
              {children}
            </ClaimDraftScopeProvider>
          </ResolveUncertainClaimContext.Provider>
        </ClaimReconciliationContext.Provider>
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
