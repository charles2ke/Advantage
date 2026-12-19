import { createContext, useContext } from 'react'
import type { Account } from './vault'

/**
 * open: no account, data is stored unencrypted.
 * locked: an account exists and its data has not been decrypted yet.
 * unlocked: the data is decrypted in memory and saved encrypted.
 */
export type VaultStatus = 'open' | 'locked' | 'unlocked'

export interface AccountContextValue {
  status: VaultStatus
  account: Account | null
  /** Creates an account and encrypts the data already stored in this browser. */
  createAccount: (name: string, password: string) => Promise<void>
  /** Resolves to false when the password is wrong. */
  unlockWithPassword: (password: string) => Promise<boolean>
  unlockWithPasskey: () => Promise<void>
  addPasskey: () => Promise<void>
  removePasskey: (id: string) => void
  lock: () => Promise<boolean>
  discardAndLock: () => void
  /** Removes the account and every record encrypted with it. */
  deleteAccount: () => void
}

const notReady = () => Promise.reject(new Error('Accounts are not available.'))

export const AccountContext = createContext<AccountContextValue>({
  status: 'open',
  account: null,
  createAccount: notReady,
  unlockWithPassword: notReady,
  unlockWithPasskey: notReady,
  addPasskey: notReady,
  removePasskey: () => undefined,
  lock: async () => false,
  discardAndLock: () => undefined,
  deleteAccount: () => undefined,
})

export function useAccount(): AccountContextValue {
  return useContext(AccountContext)
}
