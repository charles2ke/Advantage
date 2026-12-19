import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../src/App'
import type { QuoteInput } from '../src/domain/types'
import { appReducer } from '../src/state/appReducer'
import { AppProvider } from '../src/state/AppProvider'
import { emptyState, saveState, STORAGE_KEY, UNREADABLE_STORAGE_KEY } from '../src/state/storage'
import { ACCOUNT_KEY, VAULT_KEY } from '../src/state/vault'

const hooks = vi.hoisted(() => ({ whileDeriving: undefined as (() => Promise<void>) | undefined }))

// Few PBKDF2 iterations keep the tests quick; the app uses PASSWORD_ITERATIONS.
vi.mock('../src/state/vault', async (importOriginal) => {
  const vault = await importOriginal<typeof import('../src/state/vault')>()
  return {
    ...vault,
    createAccount: async (name: string, password: string) => {
      const created = await vault.createAccount(name, password, new Date(), 1000)
      await hooks.whileDeriving?.()
      return created
    },
  }
})

const PASSWORD = 'correct horse battery'

const input: QuoteInput = {
  productId: 'auto',
  applicant: {
    fullName: 'Alex Turner',
    email: 'alex@example.com',
    dateOfBirth: '1986-01-01',
    postcode: 'M1 2AB',
  },
  sumInsured: 20000,
  excess: 500,
  coverageIds: [],
  riskAnswers: { usage: 'social', claims: 'none', parking: 'driveway' },
  existingPolicies: 0,
}

function seedPolicy() {
  const now = new Date().toISOString()
  const state = [
    { type: 'quote/created', id: 'quote-1', input, now } as const,
    { type: 'quote/accepted', id: 'p1', quoteId: 'quote-1', now } as const,
  ].reduce(appReducer, emptyState)
  saveState(state, localStorage)
}

function renderApp() {
  return render(
    <AppProvider>
      <App />
    </AppProvider>,
  )
}

async function createAccount(user: ReturnType<typeof userEvent.setup>) {
  window.location.hash = '/account'
  renderApp()
  // The name is filled in from the latest quote, when there is one.
  if (!(screen.getByLabelText('Your name') as HTMLInputElement).value) {
    await user.type(screen.getByLabelText('Your name'), 'Sam Okafor')
  }
  await user.type(screen.getByLabelText('Password'), PASSWORD)
  await user.type(screen.getByLabelText('Confirm password'), PASSWORD)
  await user.click(screen.getByRole('button', { name: 'Create account and encrypt my data' }))
  await screen.findByRole('button', { name: 'Lock now' })
}

describe('Account and encryption', () => {
  it('does not create an account while unreadable recovery data exists', async () => {
    localStorage.setItem(UNREADABLE_STORAGE_KEY, '{"private":')
    const user = userEvent.setup()
    window.location.hash = '/account'
    renderApp()
    await user.type(screen.getByLabelText('Your name'), 'Sam Okafor')
    await user.type(screen.getByLabelText('Password'), PASSWORD)
    await user.type(screen.getByLabelText('Confirm password'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Create account and encrypt my data' }))

    expect(await screen.findByText(/Unreadable recovery data is still stored/)).toBeInTheDocument()
    expect(localStorage.getItem(UNREADABLE_STORAGE_KEY)).toBe('{"private":')
    expect(localStorage.getItem(ACCOUNT_KEY)).toBeNull()
  })

  it('encrypts the data and removes the unencrypted copy', async () => {
    seedPolicy()
    const user = userEvent.setup()
    await createAccount(user)

    expect(screen.getByRole('heading', { name: 'Alex Turner' })).toBeInTheDocument()
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    const vault = localStorage.getItem(VAULT_KEY)!
    expect(vault).not.toContain('Alex Turner')
    expect(vault).not.toContain('ADV-AUTO-000001')
    expect(localStorage.getItem(ACCOUNT_KEY)).not.toContain(PASSWORD)

    // Later changes stay encrypted too.
    await user.click(screen.getByRole('link', { name: /policies/i }))
    expect(screen.getByText('ADV-AUTO-000001')).toBeInTheDocument()
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('asks for a long enough, matching password', async () => {
    const user = userEvent.setup()
    window.location.hash = '/account'
    renderApp()

    await user.type(screen.getByLabelText('Password'), 'short')
    await user.type(screen.getByLabelText('Confirm password'), 'different')
    await user.click(
      screen.getByRole('button', {
        name: 'Create account and encrypt my data',
      }),
    )

    expect(await screen.findByText(/at least 12 characters/)).toBeInTheDocument()
    expect(localStorage.getItem(ACCOUNT_KEY)).toBeNull()
  })

  it('locks the data until the right password is entered', async () => {
    seedPolicy()
    const user = userEvent.setup()
    await createAccount(user)
    await user.click(screen.getByRole('button', { name: 'Lock now' }))

    expect(screen.getByRole('heading', { name: 'Unlock your data' })).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Main' })).not.toBeInTheDocument()
    expect(screen.queryByText('ADV-AUTO-000001')).not.toBeInTheDocument()

    await user.type(screen.getByLabelText('Password'), 'not the password')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('That password is not right')

    await user.clear(screen.getByLabelText('Password'))
    await user.type(screen.getByLabelText('Password'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    await user.click(await screen.findByRole('link', { name: /policies/i }))
    expect(screen.getByText('ADV-AUTO-000001')).toBeInTheDocument()
  })

  it('starts locked after a reload', async () => {
    seedPolicy()
    const user = userEvent.setup()
    await createAccount(user)
    cleanup()

    renderApp()

    expect(screen.getByRole('heading', { name: 'Unlock your data' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeInTheDocument()
  })

  it('deletes the account and its data', async () => {
    seedPolicy()
    const user = userEvent.setup()
    await createAccount(user)

    await user.click(screen.getByRole('button', { name: 'Delete account' }))
    await user.click(screen.getByRole('button', { name: 'Yes, delete my account and data' }))

    await waitFor(() => expect(localStorage.getItem(ACCOUNT_KEY)).toBeNull())
    expect(localStorage.getItem(VAULT_KEY)).toBeNull()
    expect(
      screen.getByRole('button', {
        name: 'Create account and encrypt my data',
      }),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: /policies/i }))
    expect(screen.queryByText('ADV-AUTO-000001')).not.toBeInTheDocument()
  })

  it('keeps an account another tab created while this one was deriving its key', async () => {
    const { createAccount: create, encryptState } = await vi.importActual<
      typeof import('../src/state/vault')
    >('../src/state/vault')
    const other = await create('Ana', 'another long password', new Date(), 1000)
    const otherVault = await encryptState(emptyState, other.dataKey)
    hooks.whileDeriving = async () => {
      localStorage.setItem(VAULT_KEY, otherVault)
      localStorage.setItem(ACCOUNT_KEY, JSON.stringify(other.account))
    }
    const user = userEvent.setup()
    window.location.hash = '/account'
    renderApp()

    try {
      await user.type(screen.getByLabelText('Your name'), 'Sam Okafor')
      await user.type(screen.getByLabelText('Password'), PASSWORD)
      await user.type(screen.getByLabelText('Confirm password'), PASSWORD)
      await user.click(screen.getByRole('button', { name: 'Create account and encrypt my data' }))

      expect(await screen.findByText(/created in another tab/)).toBeInTheDocument()
      expect(localStorage.getItem(VAULT_KEY)).toBe(otherVault)
      expect(JSON.parse(localStorage.getItem(ACCOUNT_KEY)!).name).toBe('Ana')
    } finally {
      hooks.whileDeriving = undefined
    }
  })

  it('says when passkeys are not available in this browser', async () => {
    const user = userEvent.setup()
    await createAccount(user)

    expect(screen.getByRole('heading', { name: 'Passkeys' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).not.toBeInTheDocument()
  })
})
