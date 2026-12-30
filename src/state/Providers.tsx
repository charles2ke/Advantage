import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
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

/**
 * Supplies the records from this browser, or from an API server while a customer is signed in to
 * one. Signing in leaves the records in this browser untouched, and they are back after signing out.
 */
export function Providers({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<RemoteSession | null>(() => loadSession())
  const [problem, setProblem] = useState<string | null>(null)

  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const current = useRef(session)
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
      change(null)
      setProblem('Your online session has ended. Sign in again to see your online records.')
    }
  }, [change, session])

  const leave = useCallback(async () => {
    change(null)
    setProblem(null)
    if (session) {
      // Changes still on their way need the session. Signing out here must work even when the
      // server cannot be reached.
      await queue.current
      await signOut(session).catch(() => undefined)
    }
  }, [change, session])

  const value = useMemo<RemoteContextValue>(
    () => ({
      session,
      problem,
      dismissProblem: () => setProblem(null),
      async signIn(url, email, password) {
        await prepareLocalToLeave.current?.()
        change(await signIn(url, email, password))
        setProblem(null)
      },
      async register(url, account) {
        await prepareLocalToLeave.current?.()
        change(await register(url, account))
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
  )
}
