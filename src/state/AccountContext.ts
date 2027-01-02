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
  /**
   * Resolves to false when the data is encrypted but stored claim files could not be. They are
   * tried again at every unlock.
   */
  createAccount: (name: string, password: string) => Promise<boolean>
  /** Resolves to false when the password is wrong. */
  unlockWithPassword: (password: string) => Promise<boolean>
  unlockWithPasskey: () => Promise<void>
  addPasskey: () => Promise<void>
  removePasskey: (id: string) => void
  /** Resolves to false when the current password is wrong. */
  changePassword: (current: string, next: string) => Promise<boolean>
  /** Replaces the recovery key; the new one is in newRecoveryKey. */
  renewRecoveryKey: () => Promise<void>
  /** Unlocks with the recovery key and sets a new password. Resolves to false when it is wrong. */
  recoverAccount: (recoveryKey: string, password: string) => Promise<boolean>
  /** A recovery key that was just issued, until the customer says it has been kept. */
  newRecoveryKey: string | null
  acknowledgeRecoveryKey: () => void
  /** Rejects if files or a new recovery key need attention; false means changes could not be saved. */
  lock: () => Promise<boolean>
  /** Rejects if claim files or a new recovery key still need attention. */
  discardAndLock: () => void
  /** Removes the account and every record encrypted with it, or rejects so deletion can be retried. */
  deleteAccount: () => Promise<void>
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
  changePassword: notReady,
  renewRecoveryKey: notReady,
  recoverAccount: notReady,
  newRecoveryKey: null,
  acknowledgeRecoveryKey: () => undefined,
  lock: async () => false,
  discardAndLock: () => undefined,
  deleteAccount: notReady,
})

export function useAccount(): AccountContextValue {
  return useContext(AccountContext)
}
