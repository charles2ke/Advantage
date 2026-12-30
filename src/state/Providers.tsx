import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { AppProvider } from './AppProvider'
import {
  changePassword,
  loadSession,
  register,
  signIn,
  signOut,
  storeSession,
  type RemoteSession,
} from './remote'
import { RemoteAppProvider } from './RemoteAppProvider'
import { RemoteContext, type RemoteContextValue } from './RemoteContext'
import { LeaveGuardContext, type LeaveGuard } from './leaveGuard'

const pendingFilesMessage =
  'Photos or documents are still being saved or need attention. Return to Claims to retry or discard them before leaving this account.'

/**
 * Supplies the records from this browser, or from an API server while a customer is signed in to
 * one. Signing in leaves the records in this browser untouched, and they are back after signing out.
 */
export function Providers({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<RemoteSession | null>(() => loadSession())
  const [problem, setProblem] = useState<string | null>(null)

  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const current = useRef(session)
  const leaveGuard = useRef<LeaveGuard | null>(null)
  const registerLeaveGuard = useCallback((guard: LeaveGuard) => {
    leaveGuard.current = guard
    return () => {
      if (leaveGuard.current === guard) leaveGuard.current = null
    }
  }, [])
  const prepareLocalToLeave = useRef<(() => Promise<void>) | null>(null)
  const registerPrepareToLeave = useCallback(
    (prepare: (() => Promise<void>) | null) => {
      prepareLocalToLeave.current = prepare
    },
    [],
  )

  const runInOrder = useCallback((request: () => Promise<void>): Promise<void> => {
    const result = queue.current.then(request)
    queue.current = result.catch(() => undefined)
    return result
  }, [])

  const change = useCallback((next: RemoteSession | null) => {
    current.current = next
    storeSession(next)
    setSession(next)
  }, [])

  const expire = useCallback(() => {
    // A late answer to a session already left must not end the one that followed it.
    if (session && current.current?.token === session.token) {
      if (leaveGuard.current?.()) {
        setProblem(`Your online session has ended. ${pendingFilesMessage}`)
        return
      }
      change(null)
      setProblem('Your online session has ended. Sign in again to see your online records.')
    }
  }, [change, session])

  const leave = useCallback(async () => {
    if (leaveGuard.current?.()) {
      setProblem(pendingFilesMessage)
      return
    }
    if (session) {
      // Keep the account mounted while its queued work can still create pending evidence.
      let snapshot: Promise<unknown>
      do {
        snapshot = queue.current
        await snapshot
      } while (snapshot !== queue.current)
      if (current.current?.token !== session.token) return
      if (leaveGuard.current?.()) {
        setProblem(pendingFilesMessage)
        return
      }
      flushSync(() => change(null))
      setProblem(null)
      await signOut(session).catch(() => undefined)
    } else {
      change(null)
      setProblem(null)
    }
  }, [change, session])

  const value = useMemo<RemoteContextValue>(
    () => ({
      session,
      problem,
      dismissProblem: () => setProblem(null),
      async signIn(url, email, password) {
        if (leaveGuard.current?.()) throw new Error(pendingFilesMessage)
        await prepareLocalToLeave.current?.()
        if (leaveGuard.current?.()) throw new Error(pendingFilesMessage)
        const next = await signIn(url, email, password)
        if (leaveGuard.current?.()) {
          await signOut(next).catch(() => undefined)
          throw new Error(pendingFilesMessage)
        }
        flushSync(() => change(next))
        setProblem(null)
      },
      async register(url, account) {
        if (leaveGuard.current?.()) throw new Error(pendingFilesMessage)
        await prepareLocalToLeave.current?.()
        if (leaveGuard.current?.()) throw new Error(pendingFilesMessage)
        const next = await register(url, account)
        if (leaveGuard.current?.()) {
          await signOut(next).catch(() => undefined)
          throw new Error(pendingFilesMessage)
        }
        flushSync(() => change(next))
        setProblem(null)
      },
      signOut: leave,
      async changePassword(current, next) {
        if (session) {
          await changePassword(session, current, next)
        }
      },
    }),
    [change, leave, problem, session],
  )

  return (
    <LeaveGuardContext.Provider value={registerLeaveGuard}>
      <RemoteContext.Provider value={value}>
        {session ? (
          <RemoteAppProvider
            key={session.token}
            session={session}
            runInOrder={runInOrder}
            onExpired={expire}
            onSignOut={() => void leave()}
            onProblem={setProblem}
          >
            {children}
          </RemoteAppProvider>
        ) : (
          <AppProvider onPrepareToLeave={registerPrepareToLeave}>{children}</AppProvider>
        )}
      </RemoteContext.Provider>
    </LeaveGuardContext.Provider>
  )
}
