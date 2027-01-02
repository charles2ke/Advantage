import { useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { setFormatLocale } from '../domain/format'
import { getMarket } from '../domain/markets'
import { AccountContext, type AccountContextValue } from './AccountContext'
import { AppContext } from './AppContext'
import { appReducer, type AppAction } from './appReducer'
import {
  clearAccountEvidence,
  encryptAllEvidence,
  isEvidenceSupported,
  keepOnlyEvidence,
  readEvidence,
  saveEvidence,
} from './evidence'
import { EvidenceContext, type EvidenceContextValue } from './EvidenceContext'
import { ClaimDraftScopeProvider } from './ClaimDraftScopeProvider'
import { LeaveGuardContext, type LeaveGuard } from './leaveGuard'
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
  changePassword as changeAccountPassword,
  createAccount as createAccountKeys,
  decryptState,
  encryptState,
  issueRecoveryKey,
  loadAccount,
  unlockWithPasskey as unlockWithPasskeyKey,
  unlockWithPassword as unlockWithPasswordKey,
  unlockWithRecoveryKey,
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

function evidenceAccountId(account: Account): string {
  return JSON.stringify([account.createdAt, account.password.salt])
}

function sameRecoveryWrapper(a: Account | null, b: Account | null): boolean {
  return (
    a?.recovery?.createdAt === b?.recovery?.createdAt &&
    a?.recovery?.key.iv === b?.recovery?.key.iv &&
    a?.recovery?.key.data === b?.recovery?.key.data
  )
}

export function AppProvider({
  children,
  onPrepareToLeave,
}: {
  children: ReactNode
  onPrepareToLeave?: (prepare: (() => Promise<() => void>) | null) => void
}) {
  const [account, setAccount] = useState<Account | null>(() => loadAccount(browserStorage()))
  const [state, reducerDispatch] = useReducer(appReducer, undefined, () =>
    // A locked account's data stays encrypted until it is unlocked.
    account ? emptyState : loadState(),
  )
  // The data key only ever lives in memory, and only while the account is unlocked.
  const dataKey = useRef<CryptoKey | null>(null)
  const [unlocked, setUnlocked] = useState(false)
  // Shown once after it is issued and never stored.
  const [newRecoveryKey, setNewRecoveryKeyState] = useState<string | null>(null)
  const newRecoveryKeyRef = useRef<string | null>(null)
  const recoveryKeyWork = useRef(0)
  const withRecoveryKeyWork = useCallback(async <T,>(work: () => Promise<T>): Promise<T> => {
    recoveryKeyWork.current += 1
    try {
      return await work()
    } finally {
      recoveryKeyWork.current -= 1
    }
  }, [])
  const setNewRecoveryKey = useCallback((key: string | null) => {
    newRecoveryKeyRef.current = key
    setNewRecoveryKeyState(key)
  }, [])
  const status = account ? (unlocked ? 'unlocked' : 'locked') : 'open'

  // State read from storage after another tab saved it does not need saving again.
  const stateFromStorage = useRef<AppState | null>(null)
  const stateRef = useRef(state)
  const dispatchInProgress = useRef(false)
  const replacementInProgress = useRef(false)
  const replacementCount = useRef(0)
  const replacementQueue = useRef<Promise<void>>(Promise.resolve())
  const replacementGeneration = useRef(0)
  const deferredActions = useRef<AppAction[]>([])
  const dispatch = useCallback((action: AppAction) => {
    if (dispatchInProgress.current || replacementInProgress.current) {
      deferredActions.current.push(action)
      return
    }
    stateRef.current = appReducer(stateRef.current, action)
    reducerDispatch(action)
  }, [reducerDispatch])
  const accountRef = useRef(account)
  const lifecycle = useRef(0)
  const deletingAccount = useRef(false)
  // Encrypted saves run one after another so that an older one never lands last.
  const saving = useRef<Promise<void>>(Promise.resolve())
  const dispatchQueue = useRef<Promise<void>>(Promise.resolve())
  const [saveFailed, setSaveFailed] = useState(false)
  const pendingGuard = useRef<LeaveGuard | null>(null)
  const registerUpstreamGuard = useContext(LeaveGuardContext)
  const registerPendingGuard = useCallback((guard: LeaveGuard) => {
    pendingGuard.current = guard
    const unregister = registerUpstreamGuard(guard)
    return () => {
      if (pendingGuard.current === guard) pendingGuard.current = null
      unregister()
    }
  }, [registerUpstreamGuard])
  const requireNoPendingFiles = useCallback(() => {
    if (pendingGuard.current?.()) {
      throw new VaultError('Photos or documents are still being saved or need attention. Return to Claims to retry or discard them before locking or changing your account.')
    }
  }, [])

  const isEvidenceKeyCurrent = useCallback(
    (key: CryptoKey | null, expected: Account | null, generation: number) => {
      if (deletingAccount.current || lifecycle.current !== generation || dataKey.current !== key) {
        return false
      }
      const stored = loadAccount(browserStorage())
      return expected ? !!key && sameAccount(stored, expected) : !stored
    },
    [],
  )

  const enqueueSave = useCallback((next: AppState, key: CryptoKey): Promise<boolean> => {
    const expected = accountRef.current
    const generation = lifecycle.current
    const result = saving.current.then(async () => {
      try {
        const sealed = await encryptState(next, key)
        const storage = browserStorage()
        if (
          !storage ||
          dataKey.current !== key ||
          lifecycle.current !== generation ||
          !sameAccount(loadAccount(storage), expected)
        ) return false
        storage.setItem(VAULT_KEY, sealed)
        return true
      } catch {
        return false
      }
    })
    saving.current = result.then(() => undefined)
    return result
  }, [])

  const replaceState = useCallback((next: AppState) => {
    stateFromStorage.current = next
    stateRef.current = next
    reducerDispatch({ type: 'state/replaced', state: next })
  }, [reducerDispatch])

  useEffect(() => {
    const key = dataKey.current
    if (state === stateFromStorage.current || status !== 'unlocked' || !key) {
      // State read from storage is already saved, so nothing is waiting to be kept, and a
      // locked account has nothing to save.
      setSaveFailed(
        state !== stateFromStorage.current && status === 'open'
          ? !!loadAccount(browserStorage()) || !saveState(state)
          : false,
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
    setNewRecoveryKey(null)
    setSaveFailed(false)
    replaceState(emptyState)
  }, [replaceState, setNewRecoveryKey])

  const prepareToLeave = useCallback(async () => {
    const requireAcknowledgedRecoveryKey = () => {
      if (newRecoveryKeyRef.current) {
        throw new VaultError('Keep and acknowledge your recovery key before switching to an online account.')
      }
      if (recoveryKeyWork.current) {
        throw new VaultError('Wait for the recovery key operation to finish before switching to an online account.')
      }
    }
    requireAcknowledgedRecoveryKey()
    let queued: Promise<void>
    do {
      queued = dispatchQueue.current
      await queued
    } while (queued !== dispatchQueue.current)
    requireAcknowledgedRecoveryKey()
    const key = dataKey.current
    if (!accountRef.current) {
      if (loadAccount(browserStorage()) || !saveState(stateRef.current)) {
        throw new Error(
          'Your local changes could not be saved. Free up browser storage and try again, or save or discard them before signing in.',
        )
      }
      return requireAcknowledgedRecoveryKey
    }
    if (!key) {
      throw new Error('Unlock your local data before switching to an online account.')
    }
    const generation = lifecycle.current
    await saving.current
    while (dataKey.current === key && lifecycle.current === generation) {
      const current = stateRef.current
      if (!(await enqueueSave(current, key))) {
        throw new Error(
          'Your local changes could not be saved. Free up browser storage and try again, or save or discard them before signing in.',
        )
      }
      do {
        queued = dispatchQueue.current
        await queued
      } while (queued !== dispatchQueue.current)
      if (current === stateRef.current) {
        requireAcknowledgedRecoveryKey()
        return requireAcknowledgedRecoveryKey
      }
    }
    throw new Error('Your local account changed. Try again before switching to an online account.')
  }, [enqueueSave])

  useEffect(() => {
    onPrepareToLeave?.(prepareToLeave)
    return () => onPrepareToLeave?.(null)
  }, [onPrepareToLeave, prepareToLeave])

  const replaceAndSave = useCallback(async (
    next: AppState,
    options?: { discardUnreadable?: boolean },
  ) => {
    const generation = lifecycle.current
    const expected = accountRef.current
    const key = dataKey.current
    const isCurrent = () => {
      const stored = loadAccount(browserStorage())
      return lifecycle.current === generation &&
        dataKey.current === key &&
        (expected ? sameAccount(stored, expected) : !stored && !accountRef.current)
    }
    if (replacementCount.current === 0) replacementGeneration.current = generation
    replacementCount.current += 1
    replacementInProgress.current = true
    const result = replacementQueue.current.then(async () => {
      let queued: Promise<void>
      do {
        queued = dispatchQueue.current
        await queued
      } while (queued !== dispatchQueue.current)

      if (!isCurrent()) return false
      let saved = false
      if (status === 'open') {
        saved = saveState(next, undefined, options)
      } else if (status === 'unlocked' && key) {
        await saving.current
        saved = await enqueueSave(next, key)
        saved = saved && isCurrent()
      }
      if (!saved) {
        setSaveFailed(true)
        return false
      }
      stateFromStorage.current = next
      stateRef.current = next
      reducerDispatch({ type: 'state/replaced', state: next })
      setSaveFailed(false)
      return true
    })
    replacementQueue.current = result.then(() => undefined, () => undefined)
    try {
      return await result
    } finally {
      replacementCount.current -= 1
      if (replacementCount.current === 0) {
        replacementInProgress.current = false
        const deferred = deferredActions.current.splice(0)
        const stored = loadAccount(browserStorage())
        const currentAccount = accountRef.current
        const currentIsValid = currentAccount
          ? !!dataKey.current && sameAccount(stored, currentAccount)
          : !stored && !dataKey.current
        if (replacementGeneration.current === lifecycle.current && currentIsValid) {
          for (const deferredAction of deferred) {
            stateRef.current = appReducer(stateRef.current, deferredAction)
            reducerDispatch(deferredAction)
          }
        }
      }
    }
  }, [enqueueSave, reducerDispatch, status])

  const lock = useCallback(async () => {
    requireNoPendingFiles()
    if (newRecoveryKeyRef.current) {
      throw new VaultError('Keep and acknowledge your recovery key before locking.')
    }
    if (replacementInProgress.current) return false
    const key = dataKey.current
    if (!key) return false
    await saving.current
    while (dataKey.current === key) {
      if (replacementInProgress.current) return false
      const current = stateRef.current
      const saved = await enqueueSave(current, key)
      if (dataKey.current !== key) return false
      if (replacementInProgress.current) return false
      if (!saved) {
        setSaveFailed(true)
        return false
      }
      if (current === stateRef.current) {
        requireNoPendingFiles()
        if (newRecoveryKeyRef.current) {
          throw new VaultError('Keep and acknowledge your recovery key before locking.')
        }
        flushSync(discardAndLock)
        return true
      }
    }
    return false
  }, [discardAndLock, enqueueSave, requireNoPendingFiles])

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
          setNewRecoveryKey(null)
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
      if (!sameRecoveryWrapper(stored, current)) {
        setNewRecoveryKey(null)
      }
      accountRef.current = stored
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
  }, [discardAndLock, replaceState, setNewRecoveryKey])

  /** Saves a change to the unlocked account, unless another tab changed the account meanwhile. */
  const updateAccount = useCallback(
    (key: CryptoKey, expected: Account, change: (stored: Account) => Account) => {
      const stored = loadAccount(browserStorage())
      if (dataKey.current !== key || !stored || !sameAccount(stored, expected)) {
        throw new VaultError('The account changed in another tab. Nothing was changed here.')
      }
      const updated = change(stored)
      writeAccount(updated)
      accountRef.current = updated
      setAccount(updated)
    },
    [],
  )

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
      // Finishes the job if encrypting the files was interrupted when the account was created.
      if (isEvidenceSupported()) {
        void (async () => {
          let stored = loadAccount(browserStorage())
          if (!stored?.evidenceEncryptionPending) {
            try {
              updateAccount(key, expected, (current) => ({
                ...current,
                evidenceEncryptionPending: true,
              }))
            } catch {
              const warningAccount = { ...expected, evidenceEncryptionPending: true as const }
              accountRef.current = warningAccount
              setAccount(warningAccount)
              return
            }
            stored = loadAccount(browserStorage())
          }
          const migrationAccount = accountRef.current
          if (!migrationAccount?.evidenceEncryptionPending || !stored?.evidenceEncryptionPending) {
            return
          }
          const complete = await encryptAllEvidence(key, () =>
            isEvidenceKeyCurrent(key, migrationAccount, generation),
          )
          if (!complete) return
          updateAccount(key, migrationAccount, (stored) => {
            const { evidenceEncryptionPending: _pending, ...finished } = stored
            return finished
          })
        })().catch(() => undefined)
      }
    },
    [isEvidenceKeyCurrent, replaceState, updateAccount],
  )

  const accountValue = useMemo<AccountContextValue>(
    () => {
      const value: AccountContextValue = {
      status,
      account,
      async createAccount(name, password) {
        requireNoPendingFiles()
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
        const accountToStore = { ...created.account, evidenceEncryptionPending: true as const }
        // Another tab may have created an account while the password key was being derived.
        if (accountRef.current || loadAccount(storage)) {
          throw new VaultError(
            'An account was created in another tab. Unlock it with that account’s password.',
          )
        }
        checkRecovery()
        requireNoPendingFiles()
        try {
          storage.setItem(VAULT_KEY, sealed)
          storage.setItem(ACCOUNT_KEY, JSON.stringify(accountToStore))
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
        const generation = lifecycle.current
        accountRef.current = accountToStore
        setAccount(accountToStore)
        setUnlocked(true)
        setNewRecoveryKey(created.recoveryKey)
        setSaveFailed(false)
        try {
          const complete = await encryptAllEvidence(created.dataKey, () =>
            isEvidenceKeyCurrent(created.dataKey, accountToStore, generation),
          )
          if (!complete) return false
          updateAccount(created.dataKey, accountToStore, (stored) => {
            const { evidenceEncryptionPending: _pending, ...finished } = stored
            return finished
          })
          return true
        } catch {
          return false
        }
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
        const added = updated.passkeys[updated.passkeys.length - 1]
        updateAccount(key, account, (stored) => ({
          ...stored,
          passkeys: [...stored.passkeys, added],
        }))
      },
      removePasskey(id) {
        const key = dataKey.current
        if (!account || !key) {
          return
        }
        updateAccount(key, account, (stored) => ({
          ...stored,
          passkeys: stored.passkeys.filter((passkey) => passkey.id !== id),
        }))
      },
      async changePassword(current, next) {
        requireNoPendingFiles()
        const key = dataKey.current
        if (!account || !key) {
          throw new VaultError('Unlock the account before changing its password.')
        }
        const generation = lifecycle.current
        if (replacementCount.current === 0) replacementGeneration.current = generation
        replacementCount.current += 1
        replacementInProgress.current = true
        const operation = replacementQueue.current.then(async () => {
          let queued: Promise<void>
          do {
            queued = dispatchQueue.current
            await queued
          } while (queued !== dispatchQueue.current)
          if (
            lifecycle.current !== generation ||
            dataKey.current !== key ||
            !sameAccount(loadAccount(browserStorage()), account)
          ) {
            throw new VaultError('The account changed before the password could be changed.')
          }
          if (!(await unlockWithPasswordKey(account, current))) {
            return false
          }
          const { password } = await changeAccountPassword(account, key, next)
          do {
            queued = dispatchQueue.current
            await queued
          } while (queued !== dispatchQueue.current)
          await saving.current
          while (dataKey.current === key && lifecycle.current === generation) {
            const currentState = stateRef.current
            if (!(await enqueueSave(currentState, key))) {
              setSaveFailed(true)
              if (!sameAccount(loadAccount(browserStorage()), account)) {
                throw new VaultError('The account changed before the password could be changed.')
              }
              throw new VaultError(
                'Your local changes could not be saved. Free up browser storage and try again.',
              )
            }
            if (currentState === stateRef.current) {
              stateFromStorage.current = currentState
              setSaveFailed(false)
              break
            }
          }
          requireNoPendingFiles()
          updateAccount(key, account, (stored) => ({ ...stored, password }))
          return true
        })
        replacementQueue.current = operation.then(() => undefined, () => undefined)
        try {
          return await operation
        } finally {
          replacementCount.current -= 1
          if (replacementCount.current === 0) {
            replacementInProgress.current = false
            const deferred = deferredActions.current.splice(0)
            const stored = loadAccount(browserStorage())
            const current = accountRef.current
            if (
              replacementGeneration.current === lifecycle.current &&
              (current
                ? !!dataKey.current && sameAccount(stored, current)
                : !stored && !dataKey.current)
            ) {
              for (const action of deferred) {
                stateRef.current = appReducer(stateRef.current, action)
                reducerDispatch(action)
              }
            }
          }
        }
      },
      async renewRecoveryKey() {
        const key = dataKey.current
        if (!account || !key) {
          throw new VaultError('Unlock the account before making a recovery key.')
        }
        const issued = await issueRecoveryKey(account, key)
        updateAccount(key, account, (stored) => ({ ...stored, recovery: issued.account.recovery }))
        setNewRecoveryKey(issued.recoveryKey)
      },
      async recoverAccount(recoveryKey, password) {
        if (!account) {
          return false
        }
        const generation = lifecycle.current
        const key = await unlockWithRecoveryKey(account, recoveryKey)
        if (!key) {
          return false
        }
        // The recovery key works once: using it sets a new password and replaces the key.
        const changed = await changeAccountPassword(account, key, password)
        const issued = await issueRecoveryKey(changed, key)
        // Checked first, so that the old password is only replaced when the data can be read.
        await readVault(key)
        const stored = loadAccount(browserStorage())
        if (
          lifecycle.current !== generation ||
          !stored ||
          !sameAccount(stored, account) ||
          stored.recovery?.createdAt !== account.recovery?.createdAt ||
          stored.recovery?.key.iv !== account.recovery?.key.iv ||
          stored.recovery?.key.data !== account.recovery?.key.data
        ) {
          throw new VaultError('The account changed while unlocking. Try again.')
        }
        const updated = { ...issued.account, passkeys: stored.passkeys }
        writeAccount(updated)
        accountRef.current = updated
        setAccount(updated)
        await unlockWith(key, updated, generation)
        setNewRecoveryKey(issued.recoveryKey)
        return true
      },
      newRecoveryKey,
      acknowledgeRecoveryKey() {
        setNewRecoveryKey(null)
      },
      lock,
      discardAndLock() {
        requireNoPendingFiles()
        if (newRecoveryKeyRef.current) {
          throw new VaultError('Keep and acknowledge your recovery key before locking.')
        }
        flushSync(discardAndLock)
      },
      async deleteAccount() {
        if (deletingAccount.current) {
          throw new VaultError('Account deletion is already in progress.')
        }
        const expected = accountRef.current
        const storage = browserStorage()
        if (!expected || !storage || !sameAccount(loadAccount(storage), expected)) {
          throw new VaultError('The account could not be deleted. Check browser storage and try again.')
        }
        deletingAccount.current = true
        lifecycle.current += 1
        const generation = lifecycle.current
        try {
          await clearAccountEvidence(evidenceAccountId(expected))
          if (lifecycle.current !== generation || !sameAccount(loadAccount(storage), expected)) {
            throw new VaultError('The account changed during deletion. Try again.')
          }
          storage.removeItem(VAULT_KEY)
          storage.removeItem(ACCOUNT_KEY)
          accountRef.current = null
          dataKey.current = null
          setAccount(null)
          setUnlocked(false)
          setNewRecoveryKey(null)
          setSaveFailed(false)
          replaceState(emptyState)
        } catch {
          throw new VaultError('The account or its claim files could not be deleted. Check browser storage and try again.')
        } finally {
          deletingAccount.current = false
        }
      },
      }
      return {
        ...value,
        createAccount: (...args) => withRecoveryKeyWork(() => value.createAccount(...args)),
        renewRecoveryKey: () => withRecoveryKeyWork(() => value.renewRecoveryKey()),
        recoverAccount: (...args) => withRecoveryKeyWork(() => value.recoverAccount(...args)),
      }
    },
    [
      account,
      discardAndLock,
      enqueueSave,
      isEvidenceKeyCurrent,
      lock,
      newRecoveryKey,
      replaceState,
      requireNoPendingFiles,
      setNewRecoveryKey,
      status,
      unlockWith,
      updateAccount,
      withRecoveryKeyWork,
    ],
  )

  const dispatchAndWait = useCallback(
    (action: AppAction) => {
      const queuedDuringReplacement = replacementInProgress.current
      const result = dispatchQueue.current.then(async () => {
        if (queuedDuringReplacement || replacementInProgress.current) {
          throw new Error('Your local records are being replaced. Try again after replacement finishes.')
        }
        const key = dataKey.current
        const generation = lifecycle.current
        const mode = key ? 'unlocked' : accountRef.current ? 'locked' : 'open'
        if (mode === 'locked') {
          throw new Error('Unlock your local data before changing it.')
        }
        dispatchInProgress.current = true
        try {
          await saving.current
          while (true) {
            if (
              lifecycle.current !== generation ||
              (mode === 'unlocked' ? dataKey.current !== key : accountRef.current !== null)
            ) {
              setSaveFailed(true)
              throw new Error('Your local account changed before this change could be saved.')
            }
            const current = stateRef.current
            const next = appReducer(current, action)
            if (next === current) {
              throw new Error('This change could not be applied. Refresh your records and try again.')
            }
            const saved =
              mode === 'open'
                ? !loadAccount(browserStorage()) && saveState(next)
                : await enqueueSave(next, key!)
            if (
              !saved ||
              lifecycle.current !== generation ||
              (mode === 'unlocked' ? dataKey.current !== key : accountRef.current !== null)
            ) {
              setSaveFailed(true)
              throw new Error(
                'Your changes could not be saved. Free up browser storage and try again.',
              )
            }
            if (current !== stateRef.current) {
              await saving.current
              continue
            }
            stateFromStorage.current = next
            stateRef.current = next
            reducerDispatch({ type: 'state/replaced', state: next })
            setSaveFailed(false)
            return
          }
        } finally {
          dispatchInProgress.current = false
          if (!replacementInProgress.current) {
            const deferred = deferredActions.current.splice(0)
            if (lifecycle.current === generation) {
              for (const deferredAction of deferred) {
                stateRef.current = appReducer(stateRef.current, deferredAction)
                reducerDispatch(deferredAction)
              }
            }
          }
        }
      })
      dispatchQueue.current = result.catch(() => undefined)
      return result
    },
    [enqueueSave, reducerDispatch],
  )

  const value = useMemo(
    () => ({
      state,
      dispatch,
      dispatchAndWait,
      refreshError: null,
      retryRefresh: async () => true,
      saveFailed,
      replaceAndSave,
    }),
    [dispatch, dispatchAndWait, replaceAndSave, saveFailed, state],
  )

  const evidenceValue = useMemo<EvidenceContextValue>(
    () => ({
      save: (_claimId, { id }, file) => {
        const key = dataKey.current
        const expected = accountRef.current
        const generation = lifecycle.current
        return id
          ? saveEvidence(id, file, key, () => isEvidenceKeyCurrent(key, expected, generation), expected ? evidenceAccountId(expected) : undefined)
          : Promise.reject(new Error('This file has no identifier.'))
      },
      read: async (_claimId, { id, type }) =>
        id && isEvidenceSupported() ? readEvidence(id, type, dataKey.current) : null,
      keepOnly: async (ids) => {
        await keepOnlyEvidence(ids)
      },
    }),
    [isEvidenceKeyCurrent],
  )

  // Set while rendering, so that every page below writes dates and amounts for the market.
  setFormatLocale(getMarket(state.settings.market).locale)

  return (
    <AccountContext.Provider value={accountValue}>
      <AppContext.Provider value={value}>
        <EvidenceContext.Provider value={evidenceValue}>
          <LeaveGuardContext.Provider value={registerPendingGuard}>
            <ClaimDraftScopeProvider
              scope={
                account
                  ? `local:${status}:${account.createdAt}:${account.password.salt}`
                  : 'local:open'
              }
              pendingScope={
                account
                  ? `local:${account.createdAt}`
                  : 'local:open'
              }
            >
              {children}
            </ClaimDraftScopeProvider>
          </LeaveGuardContext.Provider>
        </EvidenceContext.Provider>
      </AppContext.Provider>
    </AccountContext.Provider>
  )
}
