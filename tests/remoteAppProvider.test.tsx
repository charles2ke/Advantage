import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useApp } from '../src/state/AppContext'
import { useEvidence } from '../src/state/EvidenceContext'
import { appReducer } from '../src/state/appReducer'
import { RemoteAppProvider } from '../src/state/RemoteAppProvider'
import { emptyState } from '../src/state/storage'

const remote = vi.hoisted(() => ({
  fetchState: vi.fn(),
  sendAction: vi.fn(),
  uploadEvidence: vi.fn(),
}))

vi.mock('../src/state/remote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/remote')>()
  return {
    ...actual,
    fetchState: remote.fetchState,
    sendAction: remote.sendAction,
    uploadEvidence: remote.uploadEvidence,
  }
})

const session = {
  url: 'https://api.example.com',
  token: 'session-token',
  expiresAt: '2027-01-01T00:00:00.000Z',
  name: 'Sam',
  email: 'sam@example.com',
}

const quoteInput = {
  productId: 'auto' as const,
  applicant: {
    fullName: 'Sam Okafor',
    email: 'sam@example.com',
    dateOfBirth: '1990-04-04',
    postcode: 'EH1 1AA',
  },
  sumInsured: 20000,
  excess: 500,
  coverageIds: [],
  riskAnswers: { usage: 'social', claims: 'none', parking: 'garage' },
  existingPolicies: 0,
}

function Harness() {
  const { state, dispatch } = useApp()
  const evidence = useEvidence()
  return (
    <>
      <output data-testid="quote-count">{state.quotes.length}</output>
      <output data-testid="quote-premium">{state.quotes[0]?.premium.total ?? ''}</output>
      <button
        type="button"
        onClick={() =>
          dispatch({
            type: 'quote/created',
            id: 'quote-1',
            input: quoteInput,
            now: '2026-03-01T09:30:00.000Z',
          })
        }
      >
        Create quote
      </button>
      <button
        type="button"
        onClick={() =>
          dispatch({
            type: 'quote/accepted',
            id: 'policy-1',
            quoteId: 'quote-1',
            now: '2026-03-01T09:30:00.000Z',
          })
        }
      >
        Buy quote
      </button>
      <button
        type="button"
        onClick={() =>
          void evidence.save(
            'claim-1',
            { id: 'attachment-1', name: 'receipt.txt', type: 'text/plain', size: 4 },
            new Blob(['file'], { type: 'text/plain' }),
          )
        }
      >
        Upload evidence
      </button>
    </>
  )
}

function renderRemote() {
  return render(
    <RemoteAppProvider
      session={session}
      runInOrder={(request) => request()}
      onExpired={vi.fn()}
      onSignOut={vi.fn()}
      onProblem={vi.fn()}
    >
      <Harness />
    </RemoteAppProvider>,
  )
}

afterEach(() => {
  cleanup()
  remote.fetchState.mockReset()
  remote.sendAction.mockReset()
  remote.uploadEvidence.mockReset()
})

describe('remote records', () => {
  it('shows and allows purchase of a quote only after the server confirms it', async () => {
    const user = userEvent.setup()
    let confirmCreation!: () => void
    const pendingCreation = new Promise<void>((resolve) => {
      confirmCreation = resolve
    })
    remote.sendAction.mockImplementationOnce(() => pendingCreation)
    remote.sendAction.mockResolvedValue(undefined)

    const serverState = appReducer(emptyState, {
      type: 'quote/created',
      id: 'quote-1',
      input: quoteInput,
      now: '2026-03-01T09:30:00.000Z',
    })
    const authoritative = {
      ...serverState,
      quotes: serverState.quotes.map((quote) => ({
        ...quote,
        premium: { ...quote.premium, total: 1234 },
      })),
    }
    remote.fetchState.mockResolvedValueOnce(emptyState).mockResolvedValue(authoritative)

    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('button', { name: 'Create quote' }))
    expect(screen.getByTestId('quote-count')).toHaveTextContent('0')
    await user.click(screen.getByRole('button', { name: 'Buy quote' }))
    expect(remote.sendAction).toHaveBeenCalledTimes(1)

    confirmCreation()
    await waitFor(() => expect(screen.getByTestId('quote-premium')).toHaveTextContent('1234'))
    await user.click(screen.getByRole('button', { name: 'Buy quote' }))
    await waitFor(() => expect(remote.sendAction).toHaveBeenCalledTimes(2))
  })

  it('uploads evidence without fetching the full app state again', async () => {
    const user = userEvent.setup()
    remote.fetchState.mockResolvedValue(emptyState)
    remote.uploadEvidence.mockResolvedValue(undefined)

    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: 'Upload evidence' }))
    await waitFor(() => expect(remote.uploadEvidence).toHaveBeenCalledOnce())

    expect(remote.fetchState).toHaveBeenCalledTimes(1)
  })
})
