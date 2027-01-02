import { createContext, useContext } from 'react'
import type { RemoteSession } from './remote'

/** The optional connection to an Advantage API server. */
export interface RemoteContextValue {
  /** Null while the records come from this browser. */
  session: RemoteSession | null
  /** Why the last change was not kept, or why the session ended. */
  problem: string | null
  dismissProblem: () => void
  signIn: (url: string, email: string, password: string) => Promise<void>
  register: (
    url: string,
    account: { name: string; email: string; password: string },
  ) => Promise<void>
  signOut: () => Promise<void>
  reauthenticate: (password: string) => Promise<void>
  changePassword: (current: string, next: string) => Promise<void>
}

const notReady = () => Promise.reject(new Error('Online accounts are not available.'))

export const RemoteContext = createContext<RemoteContextValue>({
  session: null,
  problem: null,
  dismissProblem: () => undefined,
  signIn: notReady,
  register: notReady,
  signOut: async () => undefined,
  reauthenticate: notReady,
  changePassword: notReady,
})

export function useRemote(): RemoteContextValue {
  return useContext(RemoteContext)
}
