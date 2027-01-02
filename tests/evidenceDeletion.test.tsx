import 'fake-indexeddb/auto'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App'
import { AppProvider } from '../src/state/AppProvider'
import { createBackup } from '../src/state/backup'
import { clearEvidence, readEvidence, saveEvidence } from '../src/state/evidence'
import { emptyState } from '../src/state/storage'
import { ACCOUNT_KEY, createAccount, encryptState, VAULT_KEY } from '../src/state/vault'

const hooks = vi.hoisted(() => ({ beforeClear: undefined as (() => Promise<void>) | undefined }))
vi.mock('../src/state/evidence', async (importOriginal) => {
  const evidence = await importOriginal<typeof import('../src/state/evidence')>()
  return {
    ...evidence,
    clearAccountEvidence: async (accountId: string) => {
      await hooks.beforeClear?.()
      return evidence.clearAccountEvidence(accountId)
    },
  }
})

const indexedDBAvailable = globalThis.indexedDB
const password = 'correct horse battery'
const renderApp = () => render(<AppProvider><App /></AppProvider>)
const setIndexedDB = (value: IDBFactory | undefined) =>
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value })

beforeEach(async () => {
  await clearEvidence()
})

afterEach(() => {
  hooks.beforeClear = undefined
  setIndexedDB(indexedDBAvailable)
  vi.restoreAllMocks()
})

async function seedAccount() {
  const created = await createAccount('Sam', password, new Date(), 1000)
  localStorage.setItem(ACCOUNT_KEY, JSON.stringify(created.account))
  localStorage.setItem(VAULT_KEY, await encryptState(emptyState, created.dataKey))
}

describe('account and claim file deletion', () => {
  it.each(['locked', 'unlocked'] as const)(
    'keeps the %s account and shows a retryable error when IndexedDB is unavailable',
    async (status) => {
      await saveEvidence('private-file', new Blob(['private']), null)
      await seedAccount()
      window.location.hash = '/account'
      const user = userEvent.setup()
      const view = renderApp()
      if (status === 'unlocked') {
        await user.type(screen.getByLabelText('Password'), password)
        await user.click(screen.getByRole('button', { name: 'Unlock' }))
        await screen.findByRole('button', { name: 'Lock now' })
      }
      setIndexedDB(undefined)
      await user.click(screen.getByRole('button', {
        name: status === 'locked' ? 'Delete the account and start again' : 'Delete account',
      }))
      const confirm = screen.getByRole('group', {
        name: status === 'locked' ? 'Confirm starting again' : 'Confirm account deletion',
      })
      const deleteButton = within(confirm).getByRole('button', {
        name: status === 'locked' ? 'Yes, delete the account and its data' : 'Yes, delete my account and data',
      })
      await user.click(deleteButton)
      expect(await within(confirm).findByRole('alert')).toHaveTextContent(/could not be deleted/i)
      expect(localStorage.getItem(ACCOUNT_KEY)).not.toBeNull()
      expect(localStorage.getItem(VAULT_KEY)).not.toBeNull()

      view.unmount()
      renderApp()
      expect(screen.getByRole('heading', { name: 'Unlock your data' })).toBeInTheDocument()
      setIndexedDB(indexedDBAvailable)
      await user.click(screen.getByRole('button', { name: 'Delete the account and start again' }))
      await user.click(screen.getByRole('button', { name: 'Yes, delete the account and its data' }))
      await waitFor(() => expect(localStorage.getItem(ACCOUNT_KEY)).toBeNull())
      expect(localStorage.getItem(VAULT_KEY)).toBeNull()
      expect(await readEvidence('private-file', '', null)).toBeNull()
    },
  )

  it('waits for claim file deletion before deleting account records', async () => {
    await seedAccount()
    let release!: () => void
    hooks.beforeClear = () => new Promise<void>((resolve) => { release = resolve })
    const user = userEvent.setup()
    renderApp()
    await user.click(screen.getByRole('button', { name: 'Delete the account and start again' }))
    await user.click(screen.getByRole('button', { name: 'Yes, delete the account and its data' }))
    expect(screen.getByRole('button', { name: 'Deleting…' })).toBeDisabled()
    expect(localStorage.getItem(ACCOUNT_KEY)).not.toBeNull()
    expect(localStorage.getItem(VAULT_KEY)).not.toBeNull()
    release()
    await waitFor(() => expect(localStorage.getItem(ACCOUNT_KEY)).toBeNull())
  })

  it.each(['clear', 'restore'] as const)(
    'warns after %s if IndexedDB is unavailable',
    async (operation) => {
      await saveEvidence('old-file', new Blob(['old']), null)
      window.location.hash = '/admin'
      const user = userEvent.setup()
      renderApp()
      setIndexedDB(undefined)
      if (operation === 'clear') {
        await user.click(screen.getByRole('button', { name: 'Clear all data' }))
        await user.click(screen.getByRole('button', { name: 'Yes, clear all data' }))
      } else {
        const backup = new File([createBackup(emptyState)], 'backup.json', { type: 'application/json' })
        await user.upload(screen.getByLabelText('Restore from a backup file'), backup)
        await user.click(await screen.findByRole('button', { name: 'Restore this backup' }))
      }
      expect(await screen.findByText(/Files from earlier claims could not be removed/)).toBeInTheDocument()
      setIndexedDB(indexedDBAvailable)
      expect(await (await readEvidence('old-file', '', null))?.text()).toBe('old')
    },
  )
})
