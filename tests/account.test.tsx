import 'fake-indexeddb/auto'
import { useEffect, useState } from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../src/App'
import type { QuoteInput } from '../src/domain/types'
import { useAccount } from '../src/state/AccountContext'
import { useApp } from '../src/state/AppContext'
import { appReducer } from '../src/state/appReducer'
import { AppProvider } from '../src/state/AppProvider'
import { useEvidence } from '../src/state/EvidenceContext'
import { usePendingEvidence } from '../src/state/pendingEvidence'
import { clearEvidence, readEvidence } from '../src/state/evidence'
import { emptyState, saveState, STORAGE_KEY, UNREADABLE_STORAGE_KEY } from '../src/state/storage'
import { ACCOUNT_KEY, createAccount as createVaultAccount, VAULT_KEY } from '../src/state/vault'

const hooks = vi.hoisted(() => ({
  whileDeriving: undefined as (() => Promise<void>) | undefined,
  whileEncrypting: undefined as (() => Promise<void>) | undefined,
  whileDecrypting: undefined as (() => Promise<void>) | undefined,
  whileIssuingRecovery: undefined as (() => Promise<void>) | undefined,
  whileChangingPassword: undefined as (() => Promise<void>) | undefined,
  storageUnavailable: false,
}))

vi.mock('../src/state/storage', async (importOriginal) => {
  const storage = await importOriginal<typeof import('../src/state/storage')>()
  return {
    ...storage,
    browserStorage: () => (hooks.storageUnavailable ? undefined : storage.browserStorage()),
  }
})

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
    changePassword: async (...args: Parameters<typeof vault.changePassword>) => {
      const changed = await vault.changePassword(args[0], args[1], args[2], 1000)
      await hooks.whileChangingPassword?.()
      return changed
    },
    encryptState: async (...args: Parameters<typeof vault.encryptState>) => {
      const sealed = await vault.encryptState(...args)
      await hooks.whileEncrypting?.()
      return sealed
    },
    decryptState: async (...args: Parameters<typeof vault.decryptState>) => {
      const state = await vault.decryptState(...args)
      await hooks.whileDecrypting?.()
      return state
    },
    issueRecoveryKey: async (...args: Parameters<typeof vault.issueRecoveryKey>) => {
      const issued = await vault.issueRecoveryKey(...args)
      await hooks.whileIssuingRecovery?.()
      return issued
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

it('does not recreate plaintext after another tab creates an account', async () => {
  let app!: ReturnType<typeof useApp>
  let prepare!: () => Promise<() => void>
  function Controls() {
    const current = useApp()
    useEffect(() => { app = current }, [current])
    return null
  }
  render(
    <AppProvider onPrepareToLeave={(callback) => { if (callback) prepare = callback }}>
      <Controls />
    </AppProvider>,
  )
  const { account } = await createVaultAccount('Other tab', PASSWORD)
  localStorage.setItem(ACCOUNT_KEY, JSON.stringify(account))
  localStorage.removeItem(STORAGE_KEY)
  const change = {
    type: 'settings/updated' as const,
    settings: { ...emptyState.settings, brandName: 'Stale tab' },
  }
  await expect(app.dispatchAndWait(change)).rejects.toThrow()
  await expect(prepare()).rejects.toThrow()
  act(() => app.dispatch(change))
  await waitFor(() => expect(app.saveFailed).toBe(true))
  expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
})

function EvidenceRaceControls({
  file,
  onCreated,
  onSave,
}: {
  file: Blob
  onCreated: () => void
  onSave: (save: Promise<void>) => void
}) {
  const { createAccount, deleteAccount } = useAccount()
  const evidence = useEvidence()
  return (
    <>
      <button onClick={() => void createAccount('Sam Okafor', PASSWORD).then(onCreated)}>
        Create test account
      </button>
      <button
        onClick={() =>
          onSave(
            evidence.save(
              'claim',
              { id: 'stale-evidence', name: 'photo.jpg', type: 'image/jpeg', size: 5 },
              file,
            ),
          )
        }
      >
        Save evidence
      </button>
      <button onClick={deleteAccount}>Delete test account</button>
    </>
  )
}

function PasswordRaceControls() {
  const { state, dispatch, dispatchAndWait, replaceAndSave } = useApp()
  const { deleteAccount } = useAccount()
  const [replacementResult, setReplacementResult] = useState('')
  const [claimResult, setClaimResult] = useState('')
  return (
    <>
      <button
        type="button"
        onClick={() => {
          void replaceAndSave({
            ...state,
            dismissedNotifications: [...state.dismissedNotifications, 'replacement-record'],
          }).then((saved) => setReplacementResult(String(saved)))
        }}
      >
        Replace local records
      </button>
      <button
        type="button"
        onClick={() =>
          dispatch({
            type: 'settings/updated',
            settings: { ...state.settings, brandName: 'Deferred Cover' },
          })
        }
      >
        Defer settings change
      </button>
      <button
        type="button"
        onClick={() => {
          const now = new Date().toISOString()
          void dispatchAndWait({
            type: 'claim/created',
            id: 'password-race-claim',
            now,
            input: {
              policyNumber: state.policies[0].policyNumber,
              incidentDate: now.slice(0, 10),
              description: 'Claim saved while changing password.',
              amountClaimed: 1200,
              attachments: [],
            },
          }).then(
            () => setClaimResult('saved'),
            () => setClaimResult('failed'),
          )
        }}
      >
        Save encrypted claim
      </button>
      <button type="button" onClick={deleteAccount}>Delete account immediately</button>
      <output data-testid="replacement-result">{replacementResult}</output>
      <output data-testid="claim-result">{claimResult}</output>
      <output data-testid="claim-count">{state.claims.length}</output>
      <output data-testid="brand-name">{state.settings.brandName}</output>
      <output data-testid="dismissed">{state.dismissedNotifications.join(',')}</output>
    </>
  )
}

async function createAccount(user: ReturnType<typeof userEvent.setup>, acknowledge = true) {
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
  if (acknowledge) await user.click(screen.getByRole('button', { name: 'I have kept my recovery key' }))
}

async function createAccountWithRaceControls(user: ReturnType<typeof userEvent.setup>) {
  window.location.hash = '/account'
  render(
    <AppProvider>
      <App />
      <PasswordRaceControls />
    </AppProvider>,
  )
  await user.type(screen.getByLabelText('Your name'), 'Sam Okafor')
  await user.type(screen.getByLabelText('Password'), PASSWORD)
  await user.type(screen.getByLabelText('Confirm password'), PASSWORD)
  await user.click(screen.getByRole('button', { name: 'Create account and encrypt my data' }))
  await screen.findByRole('button', { name: 'Lock now' })
  await user.click(screen.getByRole('button', { name: 'I have kept my recovery key' }))
}

describe('Account and encryption', () => {
  it('keeps an unacknowledged recovery key when either lock action is requested', async () => {
    const user = userEvent.setup()
    function DiscardControl() {
      const { discardAndLock } = useAccount()
      const [error, setError] = useState('')
      return (
        <>
          <button type="button" onClick={() => {
            try { discardAndLock() } catch (caught) {
              setError(caught instanceof Error ? caught.message : 'Failed')
            }
          }}>Discard and lock directly</button>
          <output data-testid="discard-error">{error}</output>
        </>
      )
    }
    window.location.hash = '/account'
    render(<AppProvider><App /><DiscardControl /></AppProvider>)
    await user.clear(screen.getByLabelText('Your name'))
    await user.type(screen.getByLabelText('Your name'), 'Sam Okafor')
    await user.type(screen.getByLabelText('Password'), PASSWORD)
    await user.type(screen.getByLabelText('Confirm password'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Create account and encrypt my data' }))
    await screen.findByRole('heading', { name: 'Keep your recovery key' })
    const key = document.querySelector('.recovery-key')!.textContent!
    await user.click(screen.getByRole('button', { name: 'Lock now' }))
    expect(await screen.findByText(/acknowledge your recovery key before locking/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Discard and lock directly' }))
    expect(screen.getByTestId('discard-error')).toHaveTextContent(/acknowledge your recovery key/i)
    expect(document.querySelector('.recovery-key')).toHaveTextContent(key)
    await user.click(screen.getByRole('button', { name: 'I have kept my recovery key' }))
    await user.click(screen.getByRole('button', { name: 'Lock now' }))
    await screen.findByRole('heading', { name: 'Unlock your data' })
  })

  it('keeps unsaved claim files and blocks locking until they are explicitly handled', async () => {
    const user = userEvent.setup()
    let reject!: (error: Error) => void
    const claim = new Promise<void>((_resolve, fail) => { reject = fail })
    function PendingClaim() {
      const { save } = usePendingEvidence()
      return (
        <button type="button" onClick={() => {
          const file = new File(['receipt'], 'receipt.txt', { type: 'text/plain' })
          save('claim-1', [{
            attachment: { id: 'file-1', name: file.name, size: file.size, type: file.type },
            file,
          }], claim)
        }}>Start pending claim</button>
      )
    }

    window.location.hash = '/account'
    render(<AppProvider><App /><PendingClaim /></AppProvider>)
    await user.clear(screen.getByLabelText('Your name'))
    await user.type(screen.getByLabelText('Your name'), 'Sam Okafor')
    await user.type(screen.getByLabelText('Password'), PASSWORD)
    await user.type(screen.getByLabelText('Confirm password'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Create account and encrypt my data' }))
    await screen.findByRole('button', { name: 'Lock now' })
    await user.click(screen.getByRole('button', { name: 'I have kept my recovery key' }))
    await user.click(screen.getByRole('button', { name: 'Start pending claim' }))
    await user.click(screen.getByRole('button', { name: 'Lock now' }))
    expect(await screen.findByText(/still being saved or need attention/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Discard unsaved changes and lock' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Lock now' })).toBeInTheDocument()
    await user.type(screen.getByLabelText('Current password'), PASSWORD)
    await user.type(screen.getByLabelText('New password'), 'a different password')
    await user.type(screen.getByLabelText('Confirm new password'), 'a different password')
    await user.click(screen.getByRole('button', { name: 'Change password' }))
    expect(await screen.findAllByText(/still being saved or need attention/i)).toHaveLength(2)
    expect(screen.queryByText(/Password changed/)).not.toBeInTheDocument()

    await act(async () => reject(new Error('Claim rejected')))
    await user.click(screen.getByRole('link', { name: 'Claims' }))
    expect(await screen.findByText(/claim could not be confirmed/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Discard unsaved files' }))
    await user.click(screen.getByRole('link', { name: 'Account' }))
    await user.click(screen.getByRole('button', { name: 'Lock now' }))
    await screen.findByRole('heading', { name: 'Unlock your data' })
  })

  it('does not create an account while local claim files need attention', async () => {
    const user = userEvent.setup()
    function PendingClaim() {
      const { save } = usePendingEvidence()
      return (
        <button type="button" onClick={() => {
          const file = new File(['receipt'], 'receipt.txt', { type: 'text/plain' })
          save('claim-1', [{
            attachment: { id: 'file-1', name: file.name, size: file.size, type: file.type },
            file,
          }], Promise.reject(new Error('Claim rejected')))
        }}>Start pending claim</button>
      )
    }

    window.location.hash = '/account'
    render(<AppProvider><App /><PendingClaim /></AppProvider>)
    await user.click(screen.getByRole('button', { name: 'Start pending claim' }))
    await user.clear(screen.getByLabelText('Your name'))
    await user.type(screen.getByLabelText('Your name'), 'Sam Okafor')
    await user.type(screen.getByLabelText('Password'), PASSWORD)
    await user.type(screen.getByLabelText('Confirm password'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Create account and encrypt my data' }))
    expect(await screen.findByText(/still being saved or need attention/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Lock now' })).toBeNull()

    await user.click(screen.getByRole('link', { name: 'Claims' }))
    expect(await screen.findByText(/claim could not be confirmed/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Discard unsaved files' }))
    await user.click(screen.getByRole('link', { name: 'Account' }))
    await user.clear(screen.getByLabelText('Your name'))
    await user.type(screen.getByLabelText('Your name'), 'Sam Okafor')
    await user.type(screen.getByLabelText('Password'), PASSWORD)
    await user.type(screen.getByLabelText('Confirm password'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Create account and encrypt my data' }))
    await screen.findByRole('button', { name: 'Lock now' })
  })

  it.each([
    ['an encrypted save after its account was deleted', 'encrypted'],
    ['a keyless save after account creation', 'created'],
    ['a keyless save after account creation and deletion', 'aba'],
  ] as const)('rejects %s', async (_description, scenario) => {
    let started!: () => void
    let release!: () => void
    const began = new Promise<void>((resolve) => {
      started = resolve
    })
    const file = new Blob(['photo'])
    const readFile = file.arrayBuffer.bind(file)
    Object.defineProperty(file, 'arrayBuffer', {
      value: () =>
        new Promise<ArrayBuffer>((resolve) => {
          started()
          release = () => {
            void readFile().then(resolve)
          }
        }),
    })
    let markCreated!: () => void
    const created = new Promise<void>((resolve) => {
      markCreated = resolve
    })
    let pendingSave!: Promise<void>
    const user = userEvent.setup()
    render(
      <AppProvider>
        <EvidenceRaceControls
          file={file}
          onCreated={markCreated}
          onSave={(save) => (pendingSave = save)}
        />
      </AppProvider>,
    )

    try {
      if (scenario === 'encrypted') {
        await user.click(screen.getByRole('button', { name: 'Create test account' }))
        await created
      }
      await user.click(screen.getByRole('button', { name: 'Save evidence' }))
      await began
      if (scenario !== 'encrypted') {
        await user.click(screen.getByRole('button', { name: 'Create test account' }))
        await created
      }
      if (scenario !== 'created') {
        await user.click(screen.getByRole('button', { name: 'Delete test account' }))
        expect(localStorage.getItem(ACCOUNT_KEY)).toBeNull()
      }
      release()
      await expect(pendingSave).rejects.toThrow('account changed')
      expect(await readEvidence('stale-evidence', '', null)).toBeNull()
    } finally {
      release?.()
      await clearEvidence()
    }
  })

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

  it('keeps unsaved changes unlocked until they can be saved or explicitly discarded', async () => {
    const user = userEvent.setup()
    await createAccount(user)
    const originalSetItem = Storage.prototype.setItem
    let full = true
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === VAULT_KEY && full) throw new DOMException('Full', 'QuotaExceededError')
      originalSetItem.call(this, key, value)
    })
    try {
      await user.click(screen.getByRole('link', { name: 'Admin' }))
      await user.clear(screen.getByLabelText('Platform name'))
      await user.type(screen.getByLabelText('Platform name'), 'Updated Cover')
      await user.click(screen.getByRole('button', { name: 'Save settings' }))
      expect(await screen.findByText(/latest changes could not be saved/i)).toBeInTheDocument()
      await user.click(screen.getByRole('link', { name: 'Account' }))
      await user.click(screen.getByRole('button', { name: 'Lock now' }))
      expect(await screen.findByRole('group', { name: 'Unsaved changes' })).toHaveTextContent(
        'Download a backup',
      )
      expect(screen.queryByRole('heading', { name: 'Unlock your data' })).not.toBeInTheDocument()
      full = false
      await user.click(screen.getByRole('button', { name: 'Lock now' }))
      await screen.findByRole('heading', { name: 'Unlock your data' })
      await user.type(screen.getByLabelText('Password'), PASSWORD)
      await user.click(screen.getByRole('button', { name: 'Unlock' }))
      await waitFor(() => expect(screen.getAllByRole('banner')[0]).toHaveTextContent('Updated Cover'))
    } finally {
      setItem.mockRestore()
    }
  })

  it('waits for pending encrypted writes before locking', async () => {
    const user = userEvent.setup()
    await createAccount(user)
    let release!: () => void
    let started!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const began = new Promise<void>((resolve) => { started = resolve })
    hooks.whileEncrypting = async () => { started(); await pending }
    try {
      await user.click(screen.getByRole('link', { name: 'Admin' }))
      await user.clear(screen.getByLabelText('Platform name'))
      await user.type(screen.getByLabelText('Platform name'), 'Pending Cover')
      await user.click(screen.getByRole('button', { name: 'Save settings' }))
      await began
      await user.click(screen.getByRole('link', { name: 'Account' }))
      await user.click(screen.getByRole('button', { name: 'Lock now' }))
      expect(screen.getByRole('button', { name: 'Saving before locking…' })).toBeDisabled()
      hooks.whileEncrypting = undefined
      await act(async () => { release() })
      await screen.findByRole('heading', { name: 'Unlock your data' })
      await user.type(screen.getByLabelText('Password'), PASSWORD)
      await user.click(screen.getByRole('button', { name: 'Unlock' }))
      await waitFor(() => expect(screen.getAllByRole('banner')[0]).toHaveTextContent('Pending Cover'))
    } finally {
      hooks.whileEncrypting = undefined
      release()
    }
  })

  it('does not lock if a recovery key is issued while a lock is saving', async () => {
    const user = userEvent.setup()
    await createAccount(user)
    let release!: () => void
    let started!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const began = new Promise<void>((resolve) => { started = resolve })
    hooks.whileEncrypting = async () => { started(); await pending }
    try {
      await user.click(screen.getByRole('button', { name: 'Lock now' }))
      await began
      await user.click(screen.getByRole('button', { name: 'Replace the recovery key' }))
      const key = document.querySelector('.recovery-key')!.textContent!
      hooks.whileEncrypting = undefined
      await act(async () => { release() })
      expect(await screen.findByText(/acknowledge your recovery key before locking/i)).toBeInTheDocument()
      expect(document.querySelector('.recovery-key')).toHaveTextContent(key)
      expect(screen.queryByRole('heading', { name: 'Unlock your data' })).toBeNull()
    } finally {
      hooks.whileEncrypting = undefined
      release()
    }
  })

  it('saves pending encrypted writes before changing the password', async () => {
    seedPolicy()
    const user = userEvent.setup()
    await createAccount(user)
    const originalAccount = JSON.parse(localStorage.getItem(ACCOUNT_KEY)!)
    let releaseSave!: () => void
    let startedSave!: () => void
    const pendingSave = new Promise<void>((resolve) => { releaseSave = resolve })
    const saveStarted = new Promise<void>((resolve) => { startedSave = resolve })
    hooks.whileEncrypting = async () => { startedSave(); await pendingSave }

    try {
      await user.click(screen.getByRole('link', { name: 'Admin' }))
      await user.clear(screen.getByLabelText('Platform name'))
      await user.type(screen.getByLabelText('Platform name'), 'Saved before password')
      await user.click(screen.getByRole('button', { name: 'Save settings' }))
      await saveStarted

      let releasePasswordChange!: () => void
      let passwordChangeStarted!: () => void
      const pendingPasswordChange = new Promise<void>((resolve) => {
        releasePasswordChange = resolve
      })
      const passwordChangeReady = new Promise<void>((resolve) => {
        passwordChangeStarted = resolve
      })
      hooks.whileChangingPassword = async () => {
        passwordChangeStarted()
        await pendingPasswordChange
      }

      await user.click(screen.getByRole('link', { name: 'Account' }))
      await user.type(screen.getByLabelText('Current password'), PASSWORD)
      await user.type(screen.getByLabelText('New password'), 'a different password')
      await user.type(screen.getByLabelText('Confirm new password'), 'a different password')
      await user.click(screen.getByRole('button', { name: 'Change password' }))
      await passwordChangeReady

      hooks.whileChangingPassword = undefined
      await act(async () => {
        releasePasswordChange()
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(JSON.parse(localStorage.getItem(ACCOUNT_KEY)!).password).toEqual(originalAccount.password)

      hooks.whileEncrypting = undefined
      await act(async () => { releaseSave() })
      expect(await screen.findByText(/Password changed/)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Lock now' }))
      await screen.findByRole('heading', { name: 'Unlock your data' })
      await user.type(screen.getByLabelText('Password'), 'a different password')
      await user.click(screen.getByRole('button', { name: 'Unlock' }))
      await waitFor(() => expect(screen.getAllByRole('banner')[0]).toHaveTextContent('Saved before password'))
    } finally {
      hooks.whileEncrypting = undefined
      hooks.whileChangingPassword = undefined
      releaseSave()
    }
  })

  it('drains an in-flight encrypted claim before changing the password', async () => {
    seedPolicy()
    const user = userEvent.setup()
    await createAccountWithRaceControls(user)
    let releaseSave!: () => void
    let startedSave!: () => void
    const pendingSave = new Promise<void>((resolve) => { releaseSave = resolve })
    const saveStarted = new Promise<void>((resolve) => { startedSave = resolve })
    hooks.whileEncrypting = async () => { startedSave(); await pendingSave }

    try {
      await user.click(screen.getByRole('button', { name: 'Save encrypted claim' }))
      await saveStarted
      await user.click(screen.getByRole('link', { name: 'Account' }))
      await user.type(screen.getByLabelText('Current password'), PASSWORD)
      await user.type(screen.getByLabelText('New password'), 'a different password')
      await user.type(screen.getByLabelText('Confirm new password'), 'a different password')
      await user.click(screen.getByRole('button', { name: 'Change password' }))

      hooks.whileEncrypting = undefined
      await act(async () => { releaseSave() })
      expect(await screen.findByText(/Password changed/)).toBeInTheDocument()
      await waitFor(() => expect(screen.getByTestId('claim-result')).toHaveTextContent('saved'))
      await user.click(screen.getByRole('button', { name: 'Lock now' }))
      await screen.findByRole('heading', { name: 'Unlock your data' })
      await user.type(screen.getByLabelText('Password'), 'a different password')
      await user.click(screen.getByRole('button', { name: 'Unlock' }))
      await waitFor(() => expect(screen.getByTestId('claim-count')).toHaveTextContent('1'))
    } finally {
      hooks.whileEncrypting = undefined
      releaseSave()
    }
  })

  it('serializes password changes with record replacement and applies deferred actions', async () => {
    const user = userEvent.setup()
    await createAccountWithRaceControls(user)
    let releaseSave!: () => void
    let startedSave!: () => void
    const pendingSave = new Promise<void>((resolve) => { releaseSave = resolve })
    const saveStarted = new Promise<void>((resolve) => { startedSave = resolve })
    hooks.whileEncrypting = async () => { startedSave(); await pendingSave }

    try {
      await user.click(screen.getByRole('button', { name: 'Replace local records' }))
      await saveStarted
      await user.click(screen.getByRole('button', { name: 'Defer settings change' }))
      await user.click(screen.getByRole('link', { name: 'Account' }))
      await user.type(screen.getByLabelText('Current password'), PASSWORD)
      await user.type(screen.getByLabelText('New password'), 'a different password')
      await user.type(screen.getByLabelText('Confirm new password'), 'a different password')
      await user.click(screen.getByRole('button', { name: 'Change password' }))

      hooks.whileEncrypting = undefined
      await act(async () => { releaseSave() })
      expect(await screen.findByText(/Password changed/)).toBeInTheDocument()
      await waitFor(() =>
        expect(screen.getByTestId('replacement-result')).toHaveTextContent('true'),
      )
      await user.click(screen.getByRole('button', { name: 'Lock now' }))
      await screen.findByRole('heading', { name: 'Unlock your data' })
      await user.type(screen.getByLabelText('Password'), 'a different password')
      await user.click(screen.getByRole('button', { name: 'Unlock' }))
      await waitFor(() =>
        expect(screen.getByTestId('brand-name')).toHaveTextContent('Deferred Cover'),
      )
      expect(screen.getByTestId('dismissed')).toHaveTextContent('replacement-record')
    } finally {
      hooks.whileEncrypting = undefined
      releaseSave()
    }
  })

  it('discards deferred actions when password change loses account identity', async () => {
    const user = userEvent.setup()
    await createAccountWithRaceControls(user)
    let releasePasswordChange!: () => void
    let passwordChangeStarted!: () => void
    const pendingPasswordChange = new Promise<void>((resolve) => {
      releasePasswordChange = resolve
    })
    const passwordChangeReady = new Promise<void>((resolve) => {
      passwordChangeStarted = resolve
    })
    hooks.whileChangingPassword = async () => {
      passwordChangeStarted()
      await pendingPasswordChange
    }

    try {
      await user.click(screen.getByRole('link', { name: 'Account' }))
      await user.type(screen.getByLabelText('Current password'), PASSWORD)
      await user.type(screen.getByLabelText('New password'), 'a different password')
      await user.type(screen.getByLabelText('Confirm new password'), 'a different password')
      await user.click(screen.getByRole('button', { name: 'Change password' }))
      await passwordChangeReady

      await user.click(screen.getByRole('button', { name: 'Defer settings change' }))
      await user.click(screen.getByRole('button', { name: 'Delete account immediately' }))
      await user.type(screen.getByLabelText('Your name'), 'New customer')
      await user.type(screen.getByLabelText('Password'), 'another secure password')
      await user.type(screen.getByLabelText('Confirm password'), 'another secure password')
      await user.click(screen.getByRole('button', { name: 'Create account and encrypt my data' }))
      await screen.findByRole('button', { name: 'Lock now' })

      hooks.whileChangingPassword = undefined
      await act(async () => { releasePasswordChange() })
      await user.click(screen.getByRole('button', { name: 'Replace local records' }))
      await waitFor(() =>
        expect(screen.getByTestId('replacement-result')).toHaveTextContent('true'),
      )
      expect(screen.getByTestId('brand-name')).not.toHaveTextContent('Deferred Cover')
    } finally {
      hooks.whileChangingPassword = undefined
      releasePasswordChange()
    }
  })

  it('only discards failed saves after explicit confirmation', async () => {
    const user = userEvent.setup()
    await createAccount(user)
    const originalSetItem = Storage.prototype.setItem
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === VAULT_KEY) throw new DOMException('Full', 'QuotaExceededError')
      originalSetItem.call(this, key, value)
    })
    try {
      await user.click(screen.getByRole('link', { name: 'Admin' }))
      await user.clear(screen.getByLabelText('Platform name'))
      await user.type(screen.getByLabelText('Platform name'), 'Unsaved Cover')
      await user.click(screen.getByRole('button', { name: 'Save settings' }))
      await user.click(screen.getByRole('link', { name: 'Account' }))
      await user.click(screen.getByRole('button', { name: 'Lock now' }))
      await user.click(await screen.findByRole('button', { name: 'Keep data unlocked' }))
      expect(screen.getAllByRole('banner')[0]).toHaveTextContent('Unsaved Cover')
      await user.click(screen.getByRole('button', { name: 'Lock now' }))
      await user.click(await screen.findByRole('button', { name: 'Discard unsaved changes and lock' }))
      await screen.findByRole('heading', { name: 'Unlock your data' })
      setItem.mockRestore()
      await user.type(screen.getByLabelText('Password'), PASSWORD)
      await user.click(screen.getByRole('button', { name: 'Unlock' }))
      await waitFor(() => expect(screen.getAllByRole('banner')[0]).not.toHaveTextContent('Unsaved Cover'))
    } finally {
      setItem.mockRestore()
    }
  })

  it('reports encrypted save failure when browser storage is unavailable', async () => {
    const user = userEvent.setup()
    await createAccount(user)
    try {
      hooks.storageUnavailable = true
      await user.click(screen.getByRole('link', { name: 'Admin' }))
      await user.clear(screen.getByLabelText('Platform name'))
      await user.type(screen.getByLabelText('Platform name'), 'Unsaved Cover')
      await user.click(screen.getByRole('button', { name: 'Save settings' }))
      expect(await screen.findByText(/latest changes could not be saved/i)).toBeInTheDocument()
    } finally {
      hooks.storageUnavailable = false
    }
  })

  it('does not restore decrypted records after the account is deleted during unlock', async () => {
    seedPolicy()
    const user = userEvent.setup()
    await createAccount(user)
    await user.click(screen.getByRole('button', { name: 'Lock now' }))
    await screen.findByRole('heading', { name: 'Unlock your data' })
    let release!: () => void
    let started!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const began = new Promise<void>((resolve) => { started = resolve })
    hooks.whileDecrypting = async () => { started(); await pending }
    try {
      await user.type(screen.getByLabelText('Password'), PASSWORD)
      await user.click(screen.getByRole('button', { name: 'Unlock' }))
      await began
      await user.click(screen.getByRole('button', { name: 'Delete the account and start again' }))
      await user.click(screen.getByRole('button', { name: 'Yes, delete the account and its data' }))
      await act(async () => { release() })
      await user.click(screen.getByRole('link', { name: /policies/i }))
      expect(screen.queryByText('ADV-AUTO-000001')).not.toBeInTheDocument()
      expect(localStorage.getItem(ACCOUNT_KEY)).toBeNull()
      expect(localStorage.getItem(STORAGE_KEY) ?? '').not.toContain('ADV-AUTO-000001')
    } finally {
      hooks.whileDecrypting = undefined
      release()
    }
  })

  it('does not unlock an account replaced in another tab during decryption', async () => {
    seedPolicy()
    const user = userEvent.setup()
    await createAccount(user)
    await user.click(screen.getByRole('button', { name: 'Lock now' }))
    await screen.findByRole('heading', { name: 'Unlock your data' })
    const vault = await vi.importActual<typeof import('../src/state/vault')>('../src/state/vault')
    const other = await vault.createAccount('Ana', 'another long password', new Date(Date.now() + 1000), 1000)
    const otherVault = await vault.encryptState(emptyState, other.dataKey)
    let release!: () => void
    let started!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const began = new Promise<void>((resolve) => { started = resolve })
    hooks.whileDecrypting = async () => { started(); await pending }
    try {
      await user.type(screen.getByLabelText('Password'), PASSWORD)
      await user.click(screen.getByRole('button', { name: 'Unlock' }))
      await began
      localStorage.setItem(VAULT_KEY, otherVault)
      localStorage.setItem(ACCOUNT_KEY, JSON.stringify(other.account))
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key: ACCOUNT_KEY }))
      })
      await act(async () => { release() })
      expect(screen.getByRole('heading', { name: 'Unlock your data' })).toBeInTheDocument()
      expect(screen.queryByText('ADV-AUTO-000001')).not.toBeInTheDocument()
      expect(localStorage.getItem(VAULT_KEY)).toBe(otherVault)
    } finally {
      hooks.whileDecrypting = undefined
      release()
    }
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

  it('changes the password, after which the old one no longer unlocks', async () => {
    seedPolicy()
    const user = userEvent.setup()
    await createAccount(user)
    const change = async (current: string) => {
      await user.clear(screen.getByLabelText('Current password'))
      await user.type(screen.getByLabelText('Current password'), current)
      await user.clear(screen.getByLabelText('New password'))
      await user.type(screen.getByLabelText('New password'), 'a different password')
      await user.clear(screen.getByLabelText('Confirm new password'))
      await user.type(screen.getByLabelText('Confirm new password'), 'a different password')
      await user.click(screen.getByRole('button', { name: 'Change password' }))
    }
    await change('not the password')
    expect(await screen.findByText('The current password is not right.')).toBeInTheDocument()
    await change(PASSWORD)
    expect(await screen.findByText(/Password changed/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Lock now' }))
    await user.type(await screen.findByLabelText('Password'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('That password is not right')
    await user.clear(screen.getByLabelText('Password'))
    await user.type(screen.getByLabelText('Password'), 'a different password')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    await user.click(await screen.findByRole('link', { name: /policies/i }))
    expect(screen.getByText('ADV-AUTO-000001')).toBeInTheDocument()
  })

  it('sets a new password with the recovery key, which then works no more', async () => {
    seedPolicy()
    const user = userEvent.setup()
    await createAccount(user, false)
    const recoveryKey = document.querySelector('.recovery-key')!.textContent!
    expect(localStorage.getItem(ACCOUNT_KEY)).not.toContain(recoveryKey)
    await user.click(screen.getByRole('button', { name: 'I have kept my recovery key' }))
    expect(screen.queryByText(recoveryKey)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Lock now' }))

    const recover = async (key: string) => {
      await user.click(await screen.findByRole('button', { name: 'Use my recovery key' }))
      await user.type(screen.getByLabelText('Recovery key'), key)
      await user.type(screen.getByLabelText('New password'), 'a different password')
      await user.type(screen.getByLabelText('Confirm new password'), 'a different password')
      await user.click(screen.getByRole('button', { name: 'Set the new password' }))
    }
    await recover(recoveryKey)
    await screen.findByRole('heading', { name: 'Keep your recovery key' })
    expect(document.querySelector('.recovery-key')!.textContent).not.toBe(recoveryKey)
    await user.click(screen.getByRole('link', { name: /policies/i }))
    expect(screen.getByText('ADV-AUTO-000001')).toBeInTheDocument()

    await user.click(screen.getByRole('link', { name: 'Account' }))
    await user.click(screen.getByRole('button', { name: 'I have kept my recovery key' }))
    await user.click(screen.getByRole('button', { name: 'Lock now' }))
    await recover(recoveryKey)
    expect(await screen.findByRole('alert')).toHaveTextContent('already been used or replaced')
  })

  it('clears a recovery key displayed here when another tab replaces its wrapper', async () => {
    const user = userEvent.setup()
    await createAccount(user, false)
    const recoveryKey = document.querySelector('.recovery-key')!.textContent!
    const vault = await vi.importActual<typeof import('../src/state/vault')>(
      '../src/state/vault',
    )
    const before = JSON.parse(localStorage.getItem(ACCOUNT_KEY)!)
    const dataKey = await vault.unlockWithPassword(before, PASSWORD)
    const replaced = await vault.issueRecoveryKey(before, dataKey!)

    localStorage.setItem(ACCOUNT_KEY, JSON.stringify(replaced.account))
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: ACCOUNT_KEY }))
    })

    await waitFor(() => expect(screen.queryByText(recoveryKey)).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Lock now' })).toBeInTheDocument()
  })

  it('does not overwrite a recovery key replaced while recovery is in progress', async () => {
    seedPolicy()
    const user = userEvent.setup()
    await createAccount(user, false)
    const recoveryKey = document.querySelector('.recovery-key')!.textContent!
    await user.click(screen.getByRole('button', { name: 'I have kept my recovery key' }))
    await user.click(screen.getByRole('button', { name: 'Lock now' }))

    let release!: () => void
    let started!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const began = new Promise<void>((resolve) => {
      started = resolve
    })
    hooks.whileIssuingRecovery = async () => {
      started()
      await pending
    }

    try {
      await user.click(await screen.findByRole('button', { name: 'Use my recovery key' }))
      await user.type(screen.getByLabelText('Recovery key'), recoveryKey)
      await user.type(screen.getByLabelText('New password'), 'a different password')
      await user.type(screen.getByLabelText('Confirm new password'), 'a different password')
      await user.click(screen.getByRole('button', { name: 'Set the new password' }))
      await began

      const vault = await vi.importActual<typeof import('../src/state/vault')>(
        '../src/state/vault',
      )
      const before = JSON.parse(localStorage.getItem(ACCOUNT_KEY)!)
      const dataKey = await vault.unlockWithRecoveryKey(before, recoveryKey)
      expect(dataKey).not.toBeNull()
      const replaced = await vault.issueRecoveryKey(
        before,
        dataKey!,
        new Date(before.recovery.createdAt),
      )
      expect(replaced.account.recovery?.createdAt).toBe(before.recovery.createdAt)
      localStorage.setItem(ACCOUNT_KEY, JSON.stringify(replaced.account))
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key: ACCOUNT_KEY }))
      })

      hooks.whileIssuingRecovery = undefined
      await act(async () => {
        release()
      })

      expect(await screen.findByRole('alert')).toHaveTextContent('account changed')
      const stored = JSON.parse(localStorage.getItem(ACCOUNT_KEY)!)
      expect(stored).toEqual(replaced.account)
      expect(stored.recovery).toEqual(replaced.account.recovery)
      expect(stored.password).toEqual(before.password)
      expect(await vault.unlockWithRecoveryKey(stored, replaced.recoveryKey)).not.toBeNull()
      expect(await vault.unlockWithRecoveryKey(stored, recoveryKey)).toBeNull()
      expect(await vault.unlockWithPassword(stored, PASSWORD)).not.toBeNull()
      expect(await vault.unlockWithPassword(stored, 'a different password')).toBeNull()
    } finally {
      hooks.whileIssuingRecovery = undefined
      release()
    }
  })

  it('says when passkeys are not available in this browser', async () => {
    const user = userEvent.setup()
    await createAccount(user)

    expect(screen.getByRole('heading', { name: 'Passkeys' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).not.toBeInTheDocument()
  })
})
