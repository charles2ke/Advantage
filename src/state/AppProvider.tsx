import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { AccountContext, type AccountContextValue } from './AccountContext'
import { AppContext } from './AppContext'
import { appReducer } from './appReducer'
import {
  browserStorage,
  emptyState,
  loadState,
  requestPersistentStorage,
  saveState,
  STORAGE_KEY,
  UNREADABLE_STORAGE_KEY,
  type AppState,
} from './storage'
import {
  ACCOUNT_KEY,
  addPasskey as addPasskeyToAccount,
  createAccount as createAccountKeys,
  decryptState,
  encryptState,
  loadAccount,
  unlockWithPasskey as unlockWithPasskeyKey,
  unlockWithPassword as unlockWithPasswordKey,
  VAULT_KEY,
  VaultError,
  type Account,
} from './vault'

function writeAccount(account: Account): void {
  const storage = browserStorage()
  if (!storage) {
    throw new VaultError('Browser storage is switched off, so the account cannot be kept.')
  }
  try {
    storage.setItem(ACCOUNT_KEY, JSON.stringify(account))
  } catch {
    throw new VaultError('The account could not be saved because browser storage is full.')
  }
}

/** The state saved in the vault, or an empty state when nothing has been saved yet. */
async function readVault(dataKey: CryptoKey): Promise<AppState> {
  const raw = browserStorage()?.getItem(VAULT_KEY)
  return raw ? decryptState(raw, dataKey) : emptyState
}

function sameAccount(a: Account | null, b: Account | null): boolean {
  return !!a && !!b && a.createdAt === b.createdAt && a.password.salt === b.password.salt
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [account, setAccount] = useState<Account | null>(() => loadAccount(browserStorage()))
  const [state, dispatch] = useReducer(appReducer, undefined, () =>
    // A locked account's data stays encrypted until it is unlocked.
    account ? emptyState : loadState(),
  )
  // The data key only ever lives in memory, and only while the account is unlocked.
  const dataKey = useRef<CryptoKey | null>(null)
  const [unlocked, setUnlocked] = useState(false)
  const status = account ? (unlocked ? 'unlocked' : 'locked') : 'open'

  // State read from storage after another tab saved it does not need saving again.
  const stateFromStorage = useRef<AppState | null>(null)
  const stateRef = useRef(state)
  const accountRef = useRef(account)
  const lifecycle = useRef(0)
  // Encrypted saves run one after another so that an older one never lands last.
  const saving = useRef<Promise<void>>(Promise.resolve())
  const [saveFailed, setSaveFailed] = useState(false)

  const enqueueSave = useCallback((next: AppState, key: CryptoKey): Promise<boolean> => {
    const result = saving.current.then(async () => {
      try {
        const sealed = await encryptState(next, key)
        if (dataKey.current !== key) return false
        const storage = browserStorage()
        if (!storage) return false
        storage.setItem(VAULT_KEY, sealed)
        return true
      } catch {
        return false
      }
    })
    saving.current = result.then(() => undefined)
    return result
  }, [])

  useEffect(() => {
    stateRef.current = state
    accountRef.current = account
  })

  const replaceState = useCallback((next: AppState) => {
    stateFromStorage.current = next
    dispatch({ type: 'state/replaced', state: next })
  }, [])

  useEffect(() => {
    const key = dataKey.current
    if (state === stateFromStorage.current || status !== 'unlocked' || !key) {
      // State read from storage is already saved, so nothing is waiting to be kept, and a
      // locked account has nothing to save.
      setSaveFailed(
        state !== stateFromStorage.current && status === 'open' ? !saveState(state) : false,
      )
      return
    }
    void enqueueSave(state, key).then((saved) => {
      if (dataKey.current === key) {
        setSaveFailed(!saved)
      }
    })
  }, [enqueueSave, state, status])

  useEffect(() => {
    void requestPersistentStorage()
  }, [])

  const discardAndLock = useCallback(() => {
    lifecycle.current += 1
    dataKey.current = null
    setUnlocked(false)
    setSaveFailed(false)
    replaceState(emptyState)
  }, [replaceState])

  const lock = useCallback(async () => {
    const key = dataKey.current
    if (!key) return false
    await saving.current
    while (dataKey.current === key) {
      const current = stateRef.current
      const saved = await enqueueSave(current, key)
      if (dataKey.current !== key) return false
      if (!saved) {
        setSaveFailed(true)
        return false
      }
      if (current === stateRef.current) {
        discardAndLock()
        return true
      }
    }
    return false
  }, [discardAndLock, enqueueSave])

  useEffect(() => {
    async function handleStorage(event: StorageEvent) {
      // A null key means another tab cleared all of the site's storage.
      if (event.key !== null && ![STORAGE_KEY, ACCOUNT_KEY, VAULT_KEY].includes(event.key)) {
        return
      }
      const stored = loadAccount(browserStorage())
      const current = accountRef.current
      if (!stored) {
        // No account, or another tab deleted it: back to unencrypted data.
        if (current) {
          lifecycle.current += 1
          accountRef.current = null
          dataKey.current = null
          setUnlocked(false)
          setAccount(null)
        }
        replaceState(loadState())
        return
      }
      const key = dataKey.current
      if (!key || !sameAccount(stored, current)) {
        // Another tab created an account (or a different one); its key is not known here.
        if (key || !sameAccount(stored, current)) {
          discardAndLock()
        }
        accountRef.current = stored
        setAccount(stored)
        return
      }
      setAccount(stored)
      if (event.key === VAULT_KEY || event.key === null) {
        try {
          const next = await readVault(key)
          if (dataKey.current === key) {
            replaceState(next)
          }
        } catch {
          // Leave the data shown alone; the next change saves it again.
        }
      }
    }
    function onStorage(event: StorageEvent) {
      void handleStorage(event)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [discardAndLock, replaceState])

  const unlockWith = useCallback(
    async (key: CryptoKey, expected: Account, generation: number) => {
      const checkAccount = () => {
        if (
          lifecycle.current !== generation ||
          !sameAccount(accountRef.current, expected) ||
          !sameAccount(loadAccount(browserStorage()), expected)
        ) {
          throw new VaultError('The account changed while unlocking. Try again.')
        }
      }
      checkAccount()
      const next = await readVault(key)
      checkAccount()
      dataKey.current = key
      replaceState(next)
      setUnlocked(true)
    },
    [replaceState],
  )

  const accountValue = useMemo<AccountContextValue>(
    () => ({
      status,
      account,
      async createAccount(name, password) {
        const storage = browserStorage()
        if (!storage) {
          throw new VaultError('Browser storage is switched off, so the account cannot be kept.')
        }
        const checkRecovery = () => {
          if (storage.getItem(UNREADABLE_STORAGE_KEY) !== null) {
            throw new VaultError(
              'Unreadable recovery data is still stored. Clear all data in the admin portal before creating an account; this discards the recovery copy.',
            )
          }
          const raw = storage.getItem(STORAGE_KEY)
          if (raw !== null) {
            try {
              const parsed: unknown = JSON.parse(raw)
              if (!parsed || typeof parsed !== 'object') throw new Error()
            } catch {
              throw new VaultError(
                'Unreadable recovery data is still stored. Clear all data in the admin portal before creating an account; this discards the recovery copy.',
              )
            }
          }
        }
        checkRecovery()
        const created = await createAccountKeys(name, password)
        const current = stateRef.current
        const sealed = await encryptState(current, created.dataKey)
        // Another tab may have created an account while the password key was being derived.
        if (accountRef.current || loadAccount(storage)) {
          throw new VaultError(
            'An account was created in another tab. Unlock it with that account’s password.',
          )
        }
        checkRecovery()
        try {
          storage.setItem(VAULT_KEY, sealed)
          storage.setItem(ACCOUNT_KEY, JSON.stringify(created.account))
        } catch {
          storage.removeItem(VAULT_KEY)
          storage.removeItem(ACCOUNT_KEY)
          throw new VaultError('Your data could not be encrypted because browser storage is full.')
        }
        // The data is now kept encrypted, so the unencrypted copies are removed.
        storage.removeItem(STORAGE_KEY)
        dataKey.current = created.dataKey
        stateFromStorage.current = current
        lifecycle.current += 1
        accountRef.current = created.account
        setAccount(created.account)
        setUnlocked(true)
        setSaveFailed(false)
      },
      async unlockWithPassword(password) {
        if (!account) {
          return false
        }
        const generation = lifecycle.current
        const key = await unlockWithPasswordKey(account, password)
        if (!key) {
          return false
        }
        await unlockWith(key, account, generation)
        return true
      },
      async unlockWithPasskey() {
        if (!account) {
          return
        }
        const generation = lifecycle.current
        await unlockWith(await unlockWithPasskeyKey(account, navigator.credentials), account, generation)
      },
      async addPasskey() {
        const key = dataKey.current
        if (!account || !key) {
          throw new VaultError('Unlock the account before adding a passkey.')
        }
        const updated = await addPasskeyToAccount(account, key, {
          credentials: navigator.credentials,
          rpName: stateRef.current.settings.brandName,
          label: `Passkey ${account.passkeys.length + 1}`,
        })
        // The passkey prompt can stay open for a while; another tab may have locked, deleted or
        // replaced the account meanwhile, and its record must not be overwritten with this one.
        const stored = loadAccount(browserStorage())
        if (dataKey.current !== key || !stored || stored.createdAt !== account.createdAt) {
          throw new VaultError('The account changed in another tab. The passkey was not added.')
        }
        const added = updated.passkeys[updated.passkeys.length - 1]
        const merged = { ...stored, passkeys: [...stored.passkeys, added] }
        writeAccount(merged)
        setAccount(merged)
      },
      removePasskey(id) {
        if (!account) {
          return
        }
        const updated = {
          ...account,
          passkeys: account.passkeys.filter((passkey) => passkey.id !== id),
        }
        writeAccount(updated)
        setAccount(updated)
      },
      lock,
      discardAndLock,
      deleteAccount() {
        lifecycle.current += 1
        accountRef.current = null
        dataKey.current = null
        const storage = browserStorage()
        storage?.removeItem(VAULT_KEY)
        storage?.removeItem(ACCOUNT_KEY)
        setAccount(null)
        setUnlocked(false)
        setSaveFailed(false)
        replaceState(emptyState)
      },
    }),
    [account, discardAndLock, lock, replaceState, status, unlockWith],
  )

  const value = useMemo(() => ({ state, dispatch, saveFailed }), [state, saveFailed])

  return (
    <AccountContext.Provider value={accountValue}>
      <AppContext.Provider value={value}>{children}</AppContext.Provider>
    </AccountContext.Provider>
  )
}
