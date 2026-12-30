import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useApp } from '../src/state/AppContext'
import { useEvidence } from '../src/state/EvidenceContext'
import { appReducer } from '../src/state/appReducer'
import { RemoteAppProvider } from '../src/state/RemoteAppProvider'
import { RemoteError } from '../src/state/remote'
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
  const { state, dispatch, dispatchAndWait, refreshError, retryRefresh } = useApp()
  const evidence = useEvidence()
  const [acknowledgement, setAcknowledgement] = useState('idle')

  function dismissAndWait() {
    setAcknowledgement('waiting')
    void dispatchAndWait({ type: 'notifications/dismissed', ids: ['seen'] }).then(
      () => setAcknowledgement('acknowledged'),
      () => setAcknowledgement('rejected'),
    )
  }

  function awaitNoOp() {
    setAcknowledgement('waiting')
    void dispatchAndWait({
      type: 'quote/accepted',
      id: 'policy-1',
      quoteId: 'missing',
      now: '2026-03-01T09:30:00.000Z',
    }).then(
      () => setAcknowledgement('acknowledged'),
      () => setAcknowledgement('rejected'),
    )
  }

  function awaitUnsupported() {
    setAcknowledgement('waiting')
    void dispatchAndWait({ type: 'state/reset' }).then(
      () => setAcknowledgement('acknowledged'),
      () => setAcknowledgement('rejected'),
    )
  }

  function awaitNoOpRenewal() {
    setAcknowledgement('waiting')
    void dispatchAndWait({
      type: 'policy/renewed',
      policyId: 'policy-1',
      now: '2026-03-01T09:30:00.000Z',
    }).then(
      () => setAcknowledgement('acknowledged'),
      () => setAcknowledgement('rejected'),
    )
  }

  function acknowledgeLaterMutation() {
    setAcknowledgement('waiting')
    void dispatchAndWait({ type: 'notifications/dismissed', ids: ['later'] }).then(
      () => setAcknowledgement('acknowledged'),
      () => setAcknowledgement('rejected'),
    )
  }

  return (
    <>
      <output data-testid="quote-count">{state.quotes.length}</output>
      <output data-testid="quote-premium">{state.quotes[0]?.premium.total ?? ''}</output>
      <output data-testid="acknowledgement">{acknowledgement}</output>
      <output data-testid="dismissed">{[...state.dismissedNotifications].sort().join(',')}</output>
      <output data-testid="refresh-error">{refreshError ?? ''}</output>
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
      <button
        type="button"
        onClick={dismissAndWait}
      >
        Acknowledge mutation
      </button>
      <button type="button" onClick={awaitNoOp}>
        Await no-op mutation
      </button>
      <button type="button" onClick={awaitUnsupported}>
        Await unsupported mutation
      </button>
      <button type="button" onClick={awaitNoOpRenewal}>
        Await no-op renewal
      </button>
      <button type="button" onClick={acknowledgeLaterMutation}>
        Acknowledge later mutation
      </button>
      <button type="button" onClick={() => void retryRefresh()}>
        Retry refresh
      </button>
    </>
  )
}

function renderRemote({
  onExpired = vi.fn(),
  onProblem = vi.fn(),
}: {
  onExpired?: () => void
  onProblem?: (problem: string) => void
} = {}) {
  return render(
    <RemoteAppProvider
      session={session}
      runInOrder={(request) => request()}
      onExpired={onExpired}
      onSignOut={vi.fn()}
      onProblem={onProblem}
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

  it('resolves dispatchAndWait only after the remote mutation is acknowledged', async () => {
    const user = userEvent.setup()
    let acknowledge!: () => void
    const pending = new Promise<void>((resolve) => {
      acknowledge = resolve
    })
    remote.fetchState.mockResolvedValue(emptyState)
    remote.sendAction.mockReturnValue(pending)

    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('button', { name: 'Acknowledge mutation' }))
    expect(screen.getByTestId('acknowledgement')).toHaveTextContent('waiting')
    expect(remote.sendAction).toHaveBeenCalledOnce()

    acknowledge()
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('acknowledged'),
    )
  })

  it('rejects dispatchAndWait when the reducer makes no mutation', async () => {
    const user = userEvent.setup()
    remote.fetchState.mockResolvedValue(emptyState)
    remote.sendAction.mockResolvedValue(undefined)

    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('button', { name: 'Await no-op mutation' }))
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('rejected'),
    )

    expect(remote.sendAction).not.toHaveBeenCalled()
  })

  it('lets the server decide a renewal when the local reducer has no policy', async () => {
    const user = userEvent.setup()
    remote.fetchState.mockResolvedValue(emptyState)
    remote.sendAction.mockResolvedValue(undefined)

    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('button', { name: 'Await no-op renewal' }))
    await waitFor(() => expect(remote.sendAction).toHaveBeenCalledOnce())
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('acknowledged'),
    )
  })

  it('preserves an acknowledged write when a later mutation fails and its refresh is stale', async () => {
    const user = userEvent.setup()
    const acknowledged = appReducer(emptyState, {
      type: 'notifications/dismissed',
      ids: ['seen'],
    })
    remote.fetchState
      .mockResolvedValueOnce(emptyState)
      .mockResolvedValueOnce(acknowledged)
      .mockResolvedValue(emptyState)
    remote.sendAction.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('refused'))

    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('button', { name: 'Acknowledge mutation' }))
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('acknowledged'),
    )
    expect(screen.getByTestId('dismissed')).toHaveTextContent('seen')

    await user.click(screen.getByRole('button', { name: 'Acknowledge later mutation' }))
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('rejected'),
    )
    expect(screen.getByTestId('dismissed')).toHaveTextContent('seen')
    expect(screen.getByTestId('dismissed')).not.toHaveTextContent('later')
  })

  it('does not replay server-derived mutations and locks changes until refresh succeeds', async () => {
    const user = userEvent.setup()
    remote.fetchState.mockResolvedValueOnce(emptyState).mockRejectedValueOnce(
      new Error('refresh unavailable'),
    ).mockResolvedValue(emptyState)
    remote.sendAction.mockResolvedValue(undefined)

    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: 'Await no-op renewal' }))
    await waitFor(() => expect(screen.getByTestId('refresh-error')).toHaveTextContent('refresh unavailable'))
    expect(screen.getByTestId('quote-count')).toHaveTextContent('0')

    await user.click(screen.getByRole('button', { name: 'Acknowledge later mutation' }))
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('rejected'),
    )
    expect(remote.sendAction).toHaveBeenCalledOnce()

    await user.click(screen.getByRole('button', { name: 'Retry refresh' }))
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(3))
    await user.click(screen.getByRole('button', { name: 'Acknowledge later mutation' }))
    await waitFor(() => expect(remote.sendAction).toHaveBeenCalledTimes(2))
  })

  it('accepts subsequent remote changes after the acknowledged state was refreshed', async () => {
    const user = userEvent.setup()
    const saved = appReducer(emptyState, { type: 'notifications/dismissed', ids: ['seen'] })
    remote.fetchState
      .mockResolvedValueOnce(emptyState)
      .mockResolvedValueOnce(saved)
      .mockResolvedValue(emptyState)
    remote.sendAction.mockResolvedValue(undefined)

    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: 'Acknowledge mutation' }))
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('acknowledged'),
    )
    expect(screen.getByTestId('dismissed')).toHaveTextContent('seen')
    await user.click(screen.getByRole('button', { name: 'Retry refresh' }))
    await waitFor(() => expect(screen.getByTestId('dismissed')).toBeEmptyDOMElement())
    expect(screen.getByTestId('refresh-error')).toBeEmptyDOMElement()
  })

  it('accepts a later remote change when an acknowledged write could not be refreshed', async () => {
    const user = userEvent.setup()
    remote.fetchState
      .mockResolvedValueOnce(emptyState)
      .mockRejectedValueOnce(new Error('refresh unavailable'))
      .mockResolvedValue(emptyState)
    remote.sendAction.mockResolvedValue(undefined)

    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: 'Acknowledge mutation' }))
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('acknowledged'),
    )
    expect(screen.getByTestId('dismissed')).toHaveTextContent('seen')
    await user.click(screen.getByRole('button', { name: 'Retry refresh' }))
    await waitFor(() => expect(screen.getByTestId('dismissed')).toBeEmptyDOMElement())
    expect(screen.getByTestId('refresh-error')).toBeEmptyDOMElement()
  })

  it('rejects dispatchAndWait when the server refuses a mutation', async () => {
    const user = userEvent.setup()
    remote.fetchState.mockResolvedValue(emptyState)
    remote.sendAction.mockRejectedValueOnce(new Error('refused'))

    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('button', { name: 'Acknowledge mutation' }))
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('rejected'),
    )
    expect(remote.sendAction).toHaveBeenCalledOnce()
  })

  it('uses a successful refresh after a rejected mutation when no earlier write can be lost', async () => {
    const user = userEvent.setup()
    const refreshed = appReducer(emptyState, {
      type: 'notifications/dismissed',
      ids: ['external'],
    })
    remote.fetchState.mockResolvedValueOnce(emptyState).mockResolvedValueOnce(refreshed)
    remote.sendAction.mockRejectedValueOnce(new Error('refused'))

    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('button', { name: 'Acknowledge mutation' }))
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('rejected'),
    )
    expect(screen.getByTestId('dismissed')).toHaveTextContent('external')
  })

  it('reports an expired session without unmounting an editor awaiting rejection', async () => {
    const user = userEvent.setup()
    const onExpired = vi.fn()
    const onProblem = vi.fn()
    remote.fetchState.mockResolvedValue(emptyState)
    remote.sendAction.mockRejectedValueOnce(new RemoteError(401, 'expired'))

    renderRemote({ onExpired, onProblem })
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('button', { name: 'Acknowledge mutation' }))
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('rejected'),
    )

    expect(onExpired).not.toHaveBeenCalled()
    expect(onProblem).toHaveBeenCalledWith(
      'Your online session has ended. Sign out and sign in again to continue.',
    )
    expect(screen.getByRole('button', { name: 'Acknowledge mutation' })).toBeInTheDocument()
  })

  it('rejects dispatchAndWait when the action has no remote request', async () => {
    const user = userEvent.setup()
    remote.fetchState.mockResolvedValue(emptyState)
    remote.sendAction.mockResolvedValue(undefined)

    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('button', { name: 'Await unsupported mutation' }))
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('rejected'),
    )
    expect(remote.sendAction).not.toHaveBeenCalled()
  })
})
