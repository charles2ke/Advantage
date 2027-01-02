import 'fake-indexeddb/auto'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Providers } from '../src/state/Providers'
import { useAccount } from '../src/state/AccountContext'
import { useApp } from '../src/state/AppContext'
import { appReducer } from '../src/state/appReducer'
import { usePendingEvidence } from '../src/state/pendingEvidence'
import { useRemote } from '../src/state/RemoteContext'
import { ACCOUNT_KEY, createAccount, decryptState, encryptState, loadAccount, unlockWithPassword, VAULT_KEY } from '../src/state/vault'
import { emptyState, saveState, STORAGE_KEY } from '../src/state/storage'
import type { QuoteInput } from '../src/domain/types'

const remote = vi.hoisted(() => ({
  fetchState: vi.fn(),
  signIn: vi.fn(),
  register: vi.fn(),
  signOut: vi.fn(),
}))
const encryption = vi.hoisted(() => ({
  gate: null as Promise<void> | null,
  entered: null as (() => void) | null,
  issueGate: null as Promise<void> | null,
  issueEntered: null as (() => void) | null,
}))

vi.mock('../src/state/remote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/remote')>()
  return { ...actual, ...remote }
})

vi.mock('../src/state/vault', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/vault')>()
  return {
    ...actual,
    createAccount: (...args: Parameters<typeof actual.createAccount>) =>
      actual.createAccount(args[0], args[1], new Date(), 1000),
    encryptState: async (...args: Parameters<typeof actual.encryptState>) => {
      const sealed = await actual.encryptState(...args)
      const gate = encryption.gate
      if (gate) {
        encryption.gate = null
        encryption.entered?.()
        await gate
      }
      return sealed
    },
    issueRecoveryKey: async (...args: Parameters<typeof actual.issueRecoveryKey>) => {
      const issued = await actual.issueRecoveryKey(...args)
      encryption.issueEntered?.()
      await encryption.issueGate
      return issued
    },
  }
})

const password = 'correct horse battery'
const quoteInput: QuoteInput = {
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

function Harness() {
  const { createAccount, status, newRecoveryKey, acknowledgeRecoveryKey, renewRecoveryKey } = useAccount()
  const { dispatch, dispatchAndWait } = useApp()
  const { session, signIn, register } = useRemote()
  const [problem, setProblem] = useState('')
  const [created, setCreated] = useState(false)
  const [acknowledgement, setAcknowledgement] = useState('waiting')
  return (
    <>
      <button type="button" onClick={() => void createAccount('Sam', password).then(() => setCreated(true))}>
        Create local account
      </button>
      <output data-testid="creation-finished">{created ? 'yes' : 'no'}</output>
      <button type="button" onClick={acknowledgeRecoveryKey}>Acknowledge recovery key</button>
      <button type="button" onClick={() => void renewRecoveryKey()}>Renew recovery key</button>
      <output data-testid="recovery-key">{newRecoveryKey ?? ''}</output>
      <button
        type="button"
        onClick={() =>
          void signIn('https://server.example', 'sam@example.com', 'password').catch((error) =>
            setProblem(error instanceof Error ? error.message : 'failed'),
          )
        }
      >
        Sign in online
      </button>
      <button
        type="button"
        onClick={() =>
          void register('https://server.example', { name: 'Sam', email: 'sam@example.com', password }).catch((error) =>
            setProblem(error instanceof Error ? error.message : 'failed'),
          )
        }
      >
        Register online
      </button>
      <button
        type="button"
        onClick={() =>
          dispatch({
            type: 'quote/created',
            id: 'local-quote',
            input: quoteInput,
            now: '2026-01-01T00:00:00.000Z',
          })
        }
      >
        Change local records
      </button>
      <button
        type="button"
        onClick={() =>
          void dispatchAndWait({ type: 'notifications/dismissed', ids: ['persisted-local-change'] })
            .then(() => setAcknowledgement('saved'))
            .catch((error) =>
              setAcknowledgement(error instanceof Error ? error.message : 'failed'),
            )
        }
      >
        Persist local acknowledgement
      </button>
      <output data-testid="session-state">{session ? 'online' : 'local'}</output>
      <output data-testid="local-status">{status}</output>
      <output data-testid="local-acknowledgement">{acknowledgement}</output>
      {problem && <output>{problem}</output>}
    </>
  )
}

function ReplaceHarness() {
  const { replaceAndSave } = useApp()
  const [result, setResult] = useState('')
  return (
    <>
      <button
        type="button"
        onClick={() =>
          void replaceAndSave({ ...emptyState, dismissedNotifications: ['replacement-record'] })
            .then((saved) => setResult(saved ? 'saved' : 'failed'))
        }
      >
        Replace local records
      </button>
      <output data-testid="replacement-result">{result}</output>
    </>
  )
}

function FailedClaimHarness({ policyNumber }: { policyNumber: string }) {
  const { dispatchAndWait } = useApp()
  const { pending, save } = usePendingEvidence()
  const [problem, setProblem] = useState('')
  const description = 'A claim draft retained after local storage failed.'
  function submit() {
    const now = new Date().toISOString()
    const file = new File(['receipt'], 'receipt.txt', { type: 'text/plain' })
    const attachment = { id: 'local-file', name: file.name, type: file.type, size: file.size }
    const claim = dispatchAndWait({
      type: 'claim/created',
      id: 'local-claim',
      now,
      input: {
        policyNumber,
        incidentDate: now.slice(0, 10),
        description,
        amountClaimed: 1200,
        attachments: [attachment],
      },
    })
    save(
      'local-claim',
      [{ attachment, file }],
      claim,
      { policyNumber, incidentDate: now.slice(0, 10), description, amountClaimed: '1200' },
    )
    void claim.catch((error) => setProblem(error instanceof Error ? error.message : 'failed'))
  }
  return (
    <>
      <button type="button" onClick={submit}>Submit local claim</button>
      {problem && <output>{problem}</output>}
      <output data-testid="retained-description">{pending[0]?.draft?.description ?? ''}</output>
      <output data-testid="retained-file">{pending[0]?.files[0]?.file?.name ?? ''}</output>
      <output data-testid="claim-count">{pending.length}</output>
    </>
  )
}

function seedPolicy(): string {
  const now = new Date().toISOString()
  const state = [
    { type: 'quote/created', id: 'quote-1', input: quoteInput, now } as const,
    { type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now } as const,
  ].reduce(appReducer, emptyState)
  saveState(state, localStorage)
  return state.policies[0].policyNumber
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  sessionStorage.clear()
  vi.restoreAllMocks()
  encryption.gate = null
  encryption.entered = null
  encryption.issueGate = null
  encryption.issueEntered = null
  remote.fetchState.mockReset()
  remote.signIn.mockReset()
  remote.register.mockReset()
  remote.signOut.mockReset()
})

it('retains the claim draft and original file when local claim persistence fails', async () => {
  const user = userEvent.setup()
  const policyNumber = seedPolicy()
  const originalSetItem = Storage.prototype.setItem
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
    if (key === STORAGE_KEY) {
      throw new DOMException('Full', 'QuotaExceededError')
    }
    originalSetItem.call(this, key, value)
  })

  render(
    <Providers>
      <FailedClaimHarness policyNumber={policyNumber} />
    </Providers>,
  )
  await user.click(screen.getByRole('button', { name: 'Submit local claim' }))
  expect(await screen.findByText(/Your changes could not be saved/)).toBeInTheDocument()
  await waitFor(() => expect(screen.getByTestId('claim-count')).toHaveTextContent('1'))
  expect(screen.getByTestId('retained-description')).toHaveTextContent(
    'A claim draft retained after local storage failed.',
  )
  expect(screen.getByTestId('retained-file')).toHaveTextContent('receipt.txt')
})

it('does not acknowledge a local non-claim change before it is persisted', async () => {
  const user = userEvent.setup()
  render(
    <Providers>
      <Harness />
    </Providers>,
  )
  const originalSetItem = Storage.prototype.setItem
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
    if (key === STORAGE_KEY) throw new DOMException('Full', 'QuotaExceededError')
    originalSetItem.call(this, key, value)
  })

  try {
    await user.click(screen.getByRole('button', { name: 'Persist local acknowledgement' }))
    await waitFor(() =>
      expect(screen.getByTestId('local-acknowledgement')).toHaveTextContent(
        /could not be saved/i,
      ),
    )
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}').dismissedNotifications)
      .not.toContain('persisted-local-change')
  } finally {
    setItem.mockRestore()
  }
})

it.each([
  ['Sign in online', 'signIn'],
  ['Register online', 'register'],
] as const)('blocks %s until the recovery key is acknowledged', async (button, method) => {
  const user = userEvent.setup()
  remote[method].mockResolvedValue({
    url: 'https://server.example', token: 'online-token', expiresAt: '2099-01-01T00:00:00.000Z',
    name: 'Sam', email: 'sam@example.com',
  })
  remote.fetchState.mockResolvedValue(emptyState)
  render(<Providers><Harness /></Providers>)
  await user.click(screen.getByRole('button', { name: 'Create local account' }))
  await waitFor(() => expect(screen.getByTestId('recovery-key')).not.toBeEmptyDOMElement())
  await waitFor(() => expect(screen.getByTestId('creation-finished')).toHaveTextContent('yes'))
  const key = screen.getByTestId('recovery-key').textContent
  await user.click(screen.getByRole('button', { name: button }))
  expect(await screen.findByText(/acknowledge your recovery key before switching/i)).toBeInTheDocument()
  expect(remote[method]).not.toHaveBeenCalled()
  expect(screen.getByTestId('session-state')).toHaveTextContent('local')
  expect(screen.getByTestId('recovery-key')).toHaveTextContent(key!)
  await user.click(screen.getByRole('button', { name: 'Acknowledge recovery key' }))
  await user.click(screen.getByRole('button', { name: button }))
  await waitFor(() => expect(screen.getByTestId('session-state')).toHaveTextContent('online'))
})

it('keeps a recovery key issued while online authentication is pending', async () => {
  const user = userEvent.setup()
  let authenticate!: (value: object) => void
  remote.signIn.mockImplementation(() => new Promise((resolve) => { authenticate = resolve }))
  remote.signOut.mockResolvedValue(undefined)
  render(<Providers><Harness /></Providers>)
  await user.click(screen.getByRole('button', { name: 'Create local account' }))
  await waitFor(() => expect(screen.getByTestId('recovery-key')).not.toBeEmptyDOMElement())
  await waitFor(() => expect(screen.getByTestId('creation-finished')).toHaveTextContent('yes'))
  await user.click(screen.getByRole('button', { name: 'Acknowledge recovery key' }))
  await user.click(screen.getByRole('button', { name: 'Sign in online' }))
  await waitFor(() => expect(remote.signIn).toHaveBeenCalledOnce())
  await user.click(screen.getByRole('button', { name: 'Renew recovery key' }))
  await waitFor(() => expect(screen.getByTestId('recovery-key')).not.toBeEmptyDOMElement())
  const key = screen.getByTestId('recovery-key').textContent
  authenticate({
    url: 'https://server.example', token: 'online-token', expiresAt: '2099-01-01T00:00:00.000Z',
    name: 'Sam', email: 'sam@example.com',
  })
  expect(await screen.findByText(/acknowledge your recovery key before switching/i)).toBeInTheDocument()
  expect(screen.getByTestId('session-state')).toHaveTextContent('local')
  expect(screen.getByTestId('recovery-key')).toHaveTextContent(key!)
  expect(remote.signOut).toHaveBeenCalledOnce()
})

it('keeps a recovery key issued while the pre-switch save is in progress', async () => {
  const user = userEvent.setup()
  render(<Providers><Harness /></Providers>)
  await user.click(screen.getByRole('button', { name: 'Create local account' }))
  await waitFor(() => expect(screen.getByTestId('recovery-key')).not.toBeEmptyDOMElement())
  await waitFor(() => expect(screen.getByTestId('creation-finished')).toHaveTextContent('yes'))
  await user.click(screen.getByRole('button', { name: 'Acknowledge recovery key' }))
  let release!: () => void
  let started!: () => void
  const saving = new Promise<void>((resolve) => { started = resolve })
  encryption.gate = new Promise<void>((resolve) => { release = resolve })
  encryption.entered = started
  await user.click(screen.getByRole('button', { name: 'Sign in online' }))
  await saving
  await user.click(screen.getByRole('button', { name: 'Renew recovery key' }))
  await waitFor(() => expect(screen.getByTestId('recovery-key')).not.toBeEmptyDOMElement())
  const key = screen.getByTestId('recovery-key').textContent
  release()
  expect(await screen.findByText(/acknowledge your recovery key before switching/i)).toBeInTheDocument()
  expect(screen.getByTestId('session-state')).toHaveTextContent('local')
  expect(screen.getByTestId('recovery-key')).toHaveTextContent(key!)
  expect(remote.signIn).not.toHaveBeenCalled()
})

it('blocks switching while a replacement recovery key is being issued', async () => {
  const user = userEvent.setup()
  render(<Providers><Harness /></Providers>)
  await user.click(screen.getByRole('button', { name: 'Create local account' }))
  await waitFor(() => expect(screen.getByTestId('creation-finished')).toHaveTextContent('yes'))
  await user.click(screen.getByRole('button', { name: 'Acknowledge recovery key' }))
  let release!: () => void
  let started!: () => void
  const issuing = new Promise<void>((resolve) => { started = resolve })
  encryption.issueGate = new Promise<void>((resolve) => { release = resolve })
  encryption.issueEntered = started
  await user.click(screen.getByRole('button', { name: 'Renew recovery key' }))
  await issuing
  await user.click(screen.getByRole('button', { name: 'Sign in online' }))
  expect(await screen.findByText(/wait for the recovery key operation/i)).toBeInTheDocument()
  expect(remote.signIn).not.toHaveBeenCalled()
  release()
  await waitFor(() => expect(screen.getByTestId('recovery-key')).not.toBeEmptyDOMElement())
  expect(screen.getByTestId('session-state')).toHaveTextContent('local')
})

it('waits for the post-auth encrypted save before switching to the server session', async () => {
  const user = userEvent.setup()
  let authenticate!: (session: {
    url: string
    token: string
    expiresAt: string
    name: string
    email: string
  }) => void
  remote.signIn.mockImplementation(
    () =>
      new Promise((resolve) => {
        authenticate = resolve
      }),
  )
  remote.fetchState.mockResolvedValue(emptyState)
  remote.signOut.mockResolvedValue(undefined)
  render(
    <Providers>
      <Harness />
    </Providers>,
  )

  await user.click(screen.getByRole('button', { name: 'Create local account' }))
  await waitFor(() => expect(loadAccount(localStorage)).not.toBeNull())
  await waitFor(() => expect(screen.getByTestId('local-status')).toHaveTextContent('unlocked'))
  await waitFor(() => expect(screen.getByTestId('creation-finished')).toHaveTextContent('yes'))
  await user.click(screen.getByRole('button', { name: 'Acknowledge recovery key' }))
  await user.click(screen.getByRole('button', { name: 'Sign in online' }))
  await waitFor(() => expect(remote.signIn).toHaveBeenCalledOnce())

  let releaseEncryption!: () => void
  let signalEncryption!: () => void
  const encryptionStarted = new Promise<void>((resolve) => {
    signalEncryption = resolve
  })
  encryption.gate = new Promise<void>((resolve) => {
    releaseEncryption = resolve
  })
  encryption.entered = signalEncryption
  await user.click(screen.getByRole('button', { name: 'Change local records' }))
  await encryptionStarted
  authenticate({
    url: 'https://server.example',
    token: 'online-token',
    expiresAt: '2099-01-01T00:00:00.000Z',
    name: 'Sam',
    email: 'sam@example.com',
  })

  expect(screen.getByTestId('session-state')).toHaveTextContent('local')
  releaseEncryption()
  await waitFor(() => expect(screen.getByTestId('session-state')).toHaveTextContent('online'))

  const account = loadAccount(localStorage)!
  const key = await unlockWithPassword(account, password)
  expect(key).not.toBeNull()
  const saved = await decryptState(localStorage.getItem(VAULT_KEY)!, key!)
  expect(saved.quotes.map((quote) => quote.id)).toContain('local-quote')
})

it('preserves a normal dispatch queued during an encrypted dispatchAndWait save', async () => {
  const user = userEvent.setup()
  remote.fetchState.mockResolvedValue(emptyState)
  render(
    <Providers>
      <Harness />
    </Providers>,
  )

  await user.click(screen.getByRole('button', { name: 'Create local account' }))
  await waitFor(() => expect(screen.getByTestId('local-status')).toHaveTextContent('unlocked'))
  let releaseEncryption!: () => void
  let signalEncryption!: () => void
  const encryptionStarted = new Promise<void>((resolve) => {
    signalEncryption = resolve
  })

  encryption.gate = new Promise<void>((resolve) => {
    releaseEncryption = resolve
  })
  encryption.entered = signalEncryption

  await user.click(screen.getByRole('button', { name: 'Persist local acknowledgement' }))
  await encryptionStarted
  await user.click(screen.getByRole('button', { name: 'Change local records' }))
  releaseEncryption()
  await waitFor(() =>
    expect(screen.getByTestId('local-acknowledgement')).toHaveTextContent('saved'),
  )

  const account = loadAccount(localStorage)!
  const key = await unlockWithPassword(account, password)
  await waitFor(async () => {
    const saved = await decryptState(localStorage.getItem(VAULT_KEY)!, key!)
    expect(saved.dismissedNotifications).toContain('persisted-local-change')
    expect(saved.quotes.map((quote) => quote.id)).toContain('local-quote')
  })
})

it('keeps an action dispatched during encrypted replacement on top of the replacement', async () => {
  const user = userEvent.setup()
  render(
    <Providers>
      <Harness />
      <ReplaceHarness />
    </Providers>,
  )
  await user.click(screen.getByRole('button', { name: 'Create local account' }))
  await waitFor(() => expect(screen.getByTestId('local-status')).toHaveTextContent('unlocked'))
  const key = (await unlockWithPassword(loadAccount(localStorage)!, password))!
  const saved = () => decryptState(localStorage.getItem(VAULT_KEY)!, key)
  await user.click(screen.getByRole('button', { name: 'Persist local acknowledgement' }))
  await waitFor(async () =>
    expect((await saved()).dismissedNotifications).toContain('persisted-local-change'),
  )
  let release!: () => void
  const started = new Promise<void>((resolve) => { encryption.entered = resolve })
  encryption.gate = new Promise<void>((resolve) => { release = resolve })
  await user.click(screen.getByRole('button', { name: 'Replace local records' }))
  await started
  await user.click(screen.getByRole('button', { name: 'Change local records' }))
  release()
  await waitFor(async () => {
    const state = await saved()
    expect(state.dismissedNotifications).toEqual(['replacement-record'])
    expect(state.quotes.map((quote) => quote.id)).toEqual(['local-quote'])
  })
})

it('does not overwrite a different account installed while replacement is encrypting', async () => {
  const user = userEvent.setup()
  render(<Providers><Harness /><ReplaceHarness /></Providers>)
  await user.click(screen.getByRole('button', { name: 'Create local account' }))
  await waitFor(() => expect(screen.getByTestId('local-status')).toHaveTextContent('unlocked'))
  const other = await createAccount('Other', 'another secure password')
  const otherVault = await encryptState(emptyState, other.dataKey)
  let release!: () => void
  const started = new Promise<void>((resolve) => { encryption.entered = resolve })
  encryption.gate = new Promise<void>((resolve) => { release = resolve })
  await user.click(screen.getByRole('button', { name: 'Replace local records' }))
  await started
  localStorage.setItem(ACCOUNT_KEY, JSON.stringify(other.account))
  localStorage.setItem(VAULT_KEY, otherVault)
  release()
  await waitFor(() => expect(screen.getByTestId('replacement-result')).toHaveTextContent('failed'))
  expect(localStorage.getItem(ACCOUNT_KEY)).toBe(JSON.stringify(other.account))
  expect(localStorage.getItem(VAULT_KEY)).toBe(otherVault)
})
