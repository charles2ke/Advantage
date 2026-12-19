import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { AppContext } from './AppContext'
import { appReducer } from './appReducer'
import {
  loadState,
  requestPersistentStorage,
  saveState,
  STORAGE_KEY,
  type AppState,
} from './storage'

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(appReducer, undefined, () => loadState())
  // State read from storage after another tab saved it does not need saving again.
  const stateFromStorage = useRef<AppState | null>(null)
  const [saveFailed, setSaveFailed] = useState(false)

  useEffect(() => {
    // State read from storage is already saved, so nothing is waiting to be kept.
    setSaveFailed(state === stateFromStorage.current ? false : !saveState(state))
  }, [state])

  useEffect(() => {
    void requestPersistentStorage()
  }, [])

  useEffect(() => {
    function handleStorage(event: StorageEvent) {
      // A null key means another tab cleared all of the site's storage.
      if (event.key === null || event.key === STORAGE_KEY) {
        const next = loadState()
        stateFromStorage.current = next
        dispatch({ type: 'state/replaced', state: next })
      }
    }
    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
  }, [])

  const value = useMemo(() => ({ state, dispatch, saveFailed }), [state, saveFailed])

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}
