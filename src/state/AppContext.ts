import { createContext, useContext, type Dispatch } from 'react'
import type { AppAction } from './appReducer'
import { emptyState, type AppState } from './storage'

export interface AppContextValue {
  state: AppState
  dispatch: Dispatch<AppAction>
  /** Waits for remote acknowledgement, or local persistence for a newly created claim. */
  dispatchAndWait: (action: AppAction) => Promise<void>
  /** Error from refreshing remote records, if one needs retrying. */
  refreshError: string | null
  /** Retries a remote state refresh, resolving true when the records were loaded. */
  retryRefresh: () => Promise<boolean>
  /** True when the latest changes could not be saved in this browser. */
  saveFailed: boolean
  /** Persists a replacement before exposing it, returning false if it could not be saved. */
  replaceAndSave: (state: AppState, options?: { discardUnreadable?: boolean }) => Promise<boolean>
}

export const AppContext = createContext<AppContextValue>({
  state: emptyState,
  dispatch: () => undefined,
  dispatchAndWait: async () => {
    throw new Error('This change could not be applied. Refresh your records and try again.')
  },
  refreshError: null,
  retryRefresh: async () => true,
  saveFailed: false,
  replaceAndSave: async () => false,
})

export function useApp(): AppContextValue {
  return useContext(AppContext)
}

/** Generates an identifier, falling back to a random string where crypto is unavailable. */
export function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `id-${Math.random().toString(36).slice(2)}-${Date.now()}`
}
