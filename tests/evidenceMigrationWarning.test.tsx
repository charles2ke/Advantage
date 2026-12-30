import 'fake-indexeddb/auto'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { App } from '../src/App'
import { useAccount } from '../src/state/AccountContext'
import { AppProvider } from '../src/state/AppProvider'
import { emptyState } from '../src/state/storage'
import { clearEvidence, readEvidence, saveEvidence } from '../src/state/evidence'
import {
  ACCOUNT_KEY,
  createAccount,
  encryptState,
  loadAccount,
  VAULT_KEY,
} from '../src/state/vault'

const password = 'correct horse battery'

beforeEach(clearEvidence)

function CreateAccountControl({ onResult }: { onResult: (result: boolean) => void }) {
  const { createAccount } = useAccount()
  return (
    <button onClick={() => void createAccount('Sam', password).then(onResult)}>
      Create account
    </button>
  )
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  window.location.hash = '/'
  vi.restoreAllMocks()
})

it('keeps the account-scoped evidence encryption warning across remount and unlock when IndexedDB is unavailable', async () => {
  const originalIndexedDB = globalThis.indexedDB
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: undefined,
  })
  try {
    const created = await createAccount('Sam', password, new Date(), 1000)
    localStorage.setItem(
      ACCOUNT_KEY,
      JSON.stringify({ ...created.account, evidenceEncryptionPending: true }),
    )
    localStorage.setItem(VAULT_KEY, await encryptState(emptyState, created.dataKey))

    const tree = () => (
      <AppProvider>
        <App />
      </AppProvider>
    )
    const first = render(tree())
    expect(await screen.findByText(/Some claim files are still stored without encryption/)).toBeInTheDocument()
    first.unmount()

    render(tree())
    expect(
      screen.getByText(/Some claim files are still stored without encryption/),
    ).toBeInTheDocument()
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Password'), password)
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    await screen.findByRole('navigation', { name: 'Main' })
    await user.click(screen.getByRole('link', { name: 'Policies' }))

    expect(screen.getByText(/Some claim files are still stored without encryption/)).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(ACCOUNT_KEY)!).evidenceEncryptionPending).toBe(true)
  } finally {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: originalIndexedDB,
    })
  }
})

it('marks evidence encryption incomplete when IndexedDB is unavailable during account creation', async () => {
  await saveEvidence('legacy-file', new Blob(['private evidence']), null)
  const originalIndexedDB = globalThis.indexedDB
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: undefined,
  })
  try {
    let result: boolean | undefined
    const user = userEvent.setup()
    render(
      <AppProvider>
        <App />
        <CreateAccountControl onResult={(created) => (result = created)} />
      </AppProvider>,
    )

    await user.click(screen.getByRole('button', { name: 'Create account' }))
    await vi.waitFor(() => expect(result).toBe(false))
    expect(screen.getByText(/Some claim files are still stored without encryption/)).toBeInTheDocument()
    expect(loadAccount(localStorage)?.evidenceEncryptionPending).toBe(true)

    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: originalIndexedDB,
    })
    expect(await (await readEvidence('legacy-file', '', null))?.text()).toBe('private evidence')
  } finally {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: originalIndexedDB,
    })
  }
})

it('keeps a visible warning and retries when the marker cannot be saved on unlock', async () => {
  const user = userEvent.setup()
  await saveEvidence('legacy-file', new Blob(['private evidence']), null)
  const created = await createAccount('Sam', password, new Date(), 1000)
  localStorage.setItem(ACCOUNT_KEY, JSON.stringify(created.account))
  localStorage.setItem(VAULT_KEY, await encryptState(emptyState, created.dataKey))

  const originalSetItem = Storage.prototype.setItem
  let storageFull = true
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
    if (key === ACCOUNT_KEY && storageFull) {
      throw new DOMException('Full', 'QuotaExceededError')
    }
    originalSetItem.call(this, key, value)
  })
  window.location.hash = '/account'
  render(
    <AppProvider>
      <App />
    </AppProvider>,
  )

  await user.type(screen.getByLabelText('Password'), password)
  await user.click(screen.getByRole('button', { name: 'Unlock' }))
  expect(await screen.findByText(/Some claim files are still stored without encryption/)).toBeInTheDocument()
  expect(loadAccount(localStorage)?.evidenceEncryptionPending).toBeUndefined()
  expect(await (await readEvidence('legacy-file', '', null))?.text()).toBe('private evidence')

  storageFull = false
  await user.click(screen.getByRole('button', { name: 'Lock now' }))
  await screen.findByRole('heading', { name: 'Unlock your data' })
  await user.type(screen.getByLabelText('Password'), password)
  await user.click(screen.getByRole('button', { name: 'Unlock' }))
  await screen.findByRole('navigation', { name: 'Main' })
  await vi.waitFor(() =>
    expect(loadAccount(localStorage)?.evidenceEncryptionPending).toBeUndefined(),
  )
  expect(
    screen.queryByText(/Some claim files are still stored without encryption/),
  ).not.toBeInTheDocument()
  expect(await (await readEvidence('legacy-file', '', created.dataKey))?.text()).toBe(
    'private evidence',
  )
})
