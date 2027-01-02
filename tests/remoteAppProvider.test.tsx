import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useApp } from '../src/state/AppContext'
import { useEvidence } from '../src/state/EvidenceContext'
import { appReducer, type AppAction } from '../src/state/appReducer'
import { RemoteAppProvider } from '../src/state/RemoteAppProvider'
import { usePendingEvidence } from '../src/state/pendingEvidence'
import { RemoteError } from '../src/state/remote'
import { emptyState } from '../src/state/storage'
import { NotificationsPage } from '../src/pages/NotificationsPage'
import { MS_PER_DAY } from '../src/domain/dates'
import { cancellationBalance } from '../src/domain/policies'
import { previewAdjustment } from '../src/domain/adjustments'
import { getProduct } from '../src/domain/catalog'
import { QuoteWizard } from '../src/components/QuoteWizard'

const remote = vi.hoisted(() => ({
  fetchState: vi.fn(),
  sendAction: vi.fn(),
  uploadEvidence: vi.fn(),
  discardEvidence: vi.fn(),
}))

vi.mock('../src/state/remote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/remote')>()
  return {
    ...actual,
    fetchState: remote.fetchState,
    sendAction: remote.sendAction,
    uploadEvidence: remote.uploadEvidence,
    discardEvidence: remote.discardEvidence,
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

  function acknowledgeClaim() {
    setAcknowledgement('waiting')
    void dispatchAndWait({
      type: 'claim/created',
      id: 'claim-uncertain',
      input: {
        policyNumber: 'ADV-AUTO-000001',
        incidentDate: '2026-03-01',
        description: 'The car was damaged in a collision on the road.',
        amountClaimed: 500,
        attachments: [],
      },
      now: '2026-03-01T09:30:00.000Z',
    }).then(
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
      <button type="button" onClick={acknowledgeClaim}>
        Acknowledge uncertain claim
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
  runInOrder = (request: () => Promise<void>) => request(),
}: {
  onExpired?: () => void
  onProblem?: (problem: string) => void
  runInOrder?: (request: () => Promise<void>) => Promise<void>
} = {}) {
  return render(
    <RemoteAppProvider
      session={session}
      runInOrder={runInOrder}
      onExpired={onExpired}
      onSignOut={vi.fn()}
      onProblem={onProblem}
    >
      <Harness />
    </RemoteAppProvider>,
  )
}

function PendingClaimHarness() {
  const { dispatchAndWait, retryRefresh } = useApp()
  const { pending, save, discard } = usePendingEvidence()
  return (
    <>
      <output data-testid="pending-claim">{pending[0]?.failure ?? (pending[0] ? 'saving' : 'none')}</output>
      <button type="button" onClick={() => {
        const file = new File(['receipt'], 'receipt.txt', { type: 'text/plain' })
        const attachment = { id: 'file-1', name: file.name, type: file.type, size: file.size }
        const input = {
          policyNumber: 'ADV-AUTO-000001',
          incidentDate: '2026-03-01',
          description: 'The car was damaged in a collision on the road.',
          amountClaimed: 500,
          attachments: [attachment],
        }
        const claim = dispatchAndWait({
          type: 'claim/created', id: 'claim-uncertain', input, now: '2026-03-01T09:30:00.000Z',
        })
        save('claim-uncertain', [{ attachment, file }], claim, { ...input, amountClaimed: '500' })
      }}>Submit pending claim</button>
      <button type="button" onClick={() => void retryRefresh()}>Refresh pending claim</button>
      <button type="button" onClick={() => pending[0] && save(pending[0].claimId, pending[0].files)}>Retry pending files</button>
      <button type="button" onClick={() => pending[0] && void discard(pending[0].claimId)}>Discard pending claim</button>
    </>
  )
}

function CancellationHarness({ action }: { action: AppAction }) {
  const { state, dispatchAndWait } = useApp()
  const [result, setResult] = useState('idle')
  return (
    <>
      <output data-testid="policy-status">{state.policies[0]?.status}</output>
      <output data-testid="cancellation-result">{result}</output>
      <button type="button" onClick={() => {
        setResult('waiting')
        void dispatchAndWait(action).then(
          () => setResult('acknowledged'),
          () => setResult('rejected'),
        )
      }}>Confirm cancellation</button>
    </>
  )
}

function AdjustmentHarness({ action }: { action: AppAction }) {
  const { state, dispatchAndWait } = useApp()
  const [result, setResult] = useState('idle')
  return (
    <>
      <output data-testid="policy-sum-insured">{state.policies[0]?.sumInsured}</output>
      <output data-testid="adjustment-result">{result}</output>
      <button type="button" onClick={() => {
        setResult('waiting')
        void dispatchAndWait(action).then(
          () => setResult('acknowledged'),
          () => setResult('rejected'),
        )
      }}>Confirm adjustment</button>
    </>
  )
}

afterEach(() => {
  cleanup()
  remote.fetchState.mockReset()
  remote.sendAction.mockReset()
  remote.uploadEvidence.mockReset()
  remote.discardEvidence.mockReset()
})

describe('remote records', () => {
  it('reconciles an uncertain quote after a later remote refresh', async () => {
    const user = userEvent.setup()
    let serverState = emptyState
    let fetches = 0
    remote.fetchState.mockImplementation(async () => {
      fetches += 1
      return fetches < 3 ? emptyState : serverState
    })
    remote.sendAction.mockImplementation(async (_session: unknown, request: { json: typeof quoteInput & { id: string } }) => {
      const { id, ...input } = request.json
      serverState = appReducer(emptyState, {
        type: 'quote/created', id, input, now: new Date().toISOString(),
      })
      throw new RemoteError(0, 'Connection lost')
    })
    render(
      <RemoteAppProvider session={session} runInOrder={(request) => request()} onExpired={vi.fn()} onSignOut={vi.fn()} onProblem={vi.fn()}>
        <QuoteWizard product={getProduct('auto')} />
      </RemoteAppProvider>,
    )
    await user.type(await screen.findByLabelText('Full name'), quoteInput.applicant.fullName)
    await user.type(screen.getByLabelText('Email address'), quoteInput.applicant.email)
    await user.type(screen.getByLabelText('Date of birth'), quoteInput.applicant.dateOfBirth)
    await user.type(screen.getByLabelText('Postcode'), quoteInput.applicant.postcode)
    await user.click(screen.getByRole('button', { name: 'Continue to cover' }))
    await user.selectOptions(screen.getByLabelText('How is the vehicle used?'), 'social')
    await user.selectOptions(screen.getByLabelText('Claims in the last 5 years'), 'none')
    await user.selectOptions(screen.getByLabelText('Overnight parking'), 'garage')
    await user.click(screen.getByRole('button', { name: 'See my price' }))

    await user.click(await screen.findByRole('button', { name: 'Retry loading quote' }))
    expect(await screen.findByRole('heading', { name: 'Your quote is ready' })).toBeInTheDocument()
    expect(remote.sendAction).toHaveBeenCalledTimes(1)
  })

  it.each(['clock', 'claim'] as const)(
    'submits a server-approved cancellation despite a stale local %s',
    async (difference) => {
      const user = userEvent.setup()
      const quoted = appReducer(emptyState, {
        type: 'quote/created', id: 'quote-1', input: quoteInput, now: '2026-01-01T00:00:00.000Z',
      })
      const serverBefore = appReducer(quoted, {
        type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now: '2026-01-01T00:00:00.000Z',
      })
      const serverNow = '2026-02-11T00:00:00.000Z'
      const localBefore = difference === 'claim'
        ? appReducer(serverBefore, {
            type: 'claim/created', id: 'claim-1',
            input: {
              policyNumber: serverBefore.policies[0].policyNumber,
              incidentDate: '2026-02-01',
              description: 'The car was damaged in a collision on the road.',
              amountClaimed: 500,
            },
            now: serverNow,
          })
        : serverBefore
      if (difference === 'claim') expect(localBefore.claims).toHaveLength(1)
      const agreedBalance = cancellationBalance(serverBefore.policies[0], new Date(serverNow), serverBefore.claims)
      const action: AppAction = {
        type: 'policy/cancelled', policyId: 'policy-1',
        now: difference === 'clock' ? '2026-03-11T00:00:00.000Z' : serverNow,
        agreedBalance,
      }
      expect(appReducer(localBefore, action)).toBe(localBefore)
      const serverAfter = appReducer(serverBefore, { ...action, now: serverNow })
      expect(serverAfter.policies[0].status).toBe('cancelled')
      let acknowledge!: () => void
      remote.sendAction.mockReturnValue(new Promise<void>((resolve) => { acknowledge = resolve }))
      remote.fetchState.mockResolvedValueOnce(localBefore).mockResolvedValueOnce(serverAfter)
      render(
        <RemoteAppProvider session={session} runInOrder={(request) => request()} onExpired={vi.fn()} onSignOut={vi.fn()} onProblem={vi.fn()}>
          <CancellationHarness action={action} />
        </RemoteAppProvider>,
      )
      await user.click(await screen.findByRole('button', { name: 'Confirm cancellation' }))
      expect(remote.sendAction).toHaveBeenCalledWith(session, {
        method: 'POST',
        path: `/policies/${serverBefore.policies[0].policyNumber}/cancel`,
        json: { agreedBalance },
      })
      expect(screen.getByTestId('policy-status')).toHaveTextContent('active')
      expect(screen.getByTestId('cancellation-result')).toHaveTextContent('waiting')
      acknowledge()
      await waitFor(() => expect(screen.getByTestId('cancellation-result')).toHaveTextContent('acknowledged'))
      expect(screen.getByTestId('policy-status')).toHaveTextContent('cancelled')
    },
  )

  it('reports a server-rejected cancellation without changing the displayed policy', async () => {
    const user = userEvent.setup()
    const quoted = appReducer(emptyState, {
      type: 'quote/created', id: 'quote-1', input: quoteInput, now: '2026-01-01T00:00:00.000Z',
    })
    const initial = appReducer(quoted, {
      type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now: '2026-01-01T00:00:00.000Z',
    })
    const action: AppAction = {
      type: 'policy/cancelled', policyId: 'policy-1', now: '2026-03-11T00:00:00.000Z',
      agreedBalance: cancellationBalance(initial.policies[0], new Date('2026-02-11T00:00:00.000Z')),
    }
    expect(appReducer(initial, action)).toBe(initial)
    remote.fetchState.mockResolvedValue(initial)
    remote.sendAction.mockRejectedValue(new RemoteError(422, 'Preview cancellation again.'))
    const onProblem = vi.fn()
    render(
      <RemoteAppProvider session={session} runInOrder={(request) => request()} onExpired={vi.fn()} onSignOut={vi.fn()} onProblem={onProblem}>
        <CancellationHarness action={action} />
      </RemoteAppProvider>,
    )
    await user.click(await screen.findByRole('button', { name: 'Confirm cancellation' }))
    await waitFor(() => expect(screen.getByTestId('cancellation-result')).toHaveTextContent('rejected'))
    expect(remote.sendAction).toHaveBeenCalledOnce()
    expect(onProblem).toHaveBeenCalledWith('Preview cancellation again.')
    expect(screen.getByTestId('policy-status')).toHaveTextContent('active')
  })

  it('waits for each dismiss-all batch and permits retry after a failed batch', async () => {
    let serverState = Array.from({ length: 205 }, (_, index) => index).reduce(
      (state, index) => appReducer(state, {
        type: 'quote/created',
        id: `quote-${index}`,
        input: quoteInput,
        now: new Date(Date.now() - 28 * MS_PER_DAY).toISOString(),
      }),
      emptyState,
    )
    let release!: () => void
    const firstRequest = new Promise<void>((resolve) => { release = resolve })
    let attempts = 0
    remote.fetchState.mockImplementation(async () => serverState)
    remote.sendAction.mockImplementation(async (_session: unknown, request: { json?: unknown }) => {
      attempts += 1
      if (attempts === 1) await firstRequest
      if (attempts === 2) throw new Error('Rejected')
      const { ids } = request.json as { ids: string[] }
      serverState = appReducer(serverState, { type: 'notifications/dismissed', ids })
    })
    render(
      <RemoteAppProvider
        session={session}
        runInOrder={(request) => request()}
        onExpired={vi.fn()}
        onSignOut={vi.fn()}
        onProblem={vi.fn()}
      >
        <NotificationsPage />
      </RemoteAppProvider>,
    )
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Dismiss all' }))
    expect(remote.sendAction).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Dismiss all' })).toBeDisabled()
    release()
    await screen.findByText('Some alerts could not be dismissed. Try again.')
    expect(remote.sendAction).toHaveBeenCalledTimes(2)
    expect(serverState.dismissedNotifications).toHaveLength(100)
    expect(screen.getAllByRole('button', { name: /^Dismiss:/ })).toHaveLength(105)

    await user.click(screen.getByRole('button', { name: 'Dismiss all' }))
    await screen.findByText(/You are up to date/)
    await waitFor(() => expect(serverState.dismissedNotifications).toHaveLength(205))
    const batches = remote.sendAction.mock.calls.map(([, request]) =>
      (request.json as { ids: string[] }).ids,
    )
    expect(batches.map((ids) => ids.length)).toEqual([100, 100, 100, 5])
    expect(batches[2]).toEqual(batches[1])
  })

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

  it('queues supported actions while a remote write and refresh are pending', async () => {
    const user = userEvent.setup()
    let acknowledgeFirst!: () => void
    const first = new Promise<void>((resolve) => {
      acknowledgeFirst = resolve
    })
    let queue = Promise.resolve()
    const runInOrder = (request: () => Promise<void>) => {
      const next = queue.then(request, request)
      queue = next.catch(() => undefined)
      return next
    }
    remote.fetchState.mockResolvedValue(emptyState)
    remote.sendAction.mockReturnValueOnce(first).mockResolvedValueOnce(undefined)

    renderRemote({ runInOrder })
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('button', { name: 'Acknowledge mutation' }))
    await user.click(screen.getByRole('button', { name: 'Acknowledge later mutation' }))
    expect(remote.sendAction).toHaveBeenCalledOnce()

    acknowledgeFirst()
    await waitFor(() => expect(remote.sendAction).toHaveBeenCalledTimes(2))
  })

  it.each([0, 408, 500, 503])(
    'reconciles an ambiguous claim response with status %i when refreshed state contains the client claim id',
    async (status) => {
      const user = userEvent.setup()
      const quoted = appReducer(emptyState, {
        type: 'quote/created', id: 'quote-1', input: quoteInput, now: '2026-02-28T09:30:00.000Z',
      })
      const initial = appReducer(quoted, {
        type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now: '2026-02-28T09:30:00.000Z',
      })
      const saved = appReducer(initial, {
        type: 'claim/created',
        id: 'claim-uncertain',
        input: {
          policyNumber: 'ADV-AUTO-000001',
          incidentDate: '2026-03-01',
          description: 'The car was damaged in a collision on the road.',
          amountClaimed: 500,
          attachments: [],
        },
        now: '2026-03-01T09:30:00.000Z',
      })
      expect(saved.claims).toHaveLength(1)
      remote.fetchState.mockResolvedValueOnce(initial).mockResolvedValueOnce(saved)
      remote.sendAction.mockRejectedValueOnce(new RemoteError(status, 'response lost'))

      renderRemote()
      await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))
      await user.click(screen.getByRole('button', { name: 'Acknowledge uncertain claim' }))

      await waitFor(() =>
        expect(screen.getByTestId('acknowledgement')).toHaveTextContent('acknowledged'),
      )
    },
  )

  it.each([
    { status: 0, conflict: false, uploads: 1 },
    { status: 408, conflict: false, uploads: 1 },
    { status: 500, conflict: false, uploads: 1 },
    { status: 503, conflict: false, uploads: 1 },
    { status: 0, conflict: true, uploads: 0 },
    { status: 503, conflict: true, uploads: 0 },
    { status: 409, conflict: false, uploads: 0 },
  ])('reconciles pending files only after a later matching refresh ($status, $conflict)', async ({ status, conflict, uploads }) => {
    const user = userEvent.setup()
    const quoted = appReducer(emptyState, {
      type: 'quote/created', id: 'quote-1', input: quoteInput, now: '2026-02-28T09:30:00.000Z',
    })
    const initial = appReducer(quoted, {
      type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now: '2026-02-28T09:30:00.000Z',
    })
    const saved = appReducer(initial, {
      type: 'claim/created', id: 'claim-uncertain',
      input: {
        policyNumber: 'ADV-AUTO-000001', incidentDate: '2026-03-01',
        description: 'The car was damaged in a collision on the road.',
        amountClaimed: conflict ? 600 : 500,
        attachments: [{ id: 'file-1', name: 'receipt.txt', type: 'text/plain', size: 7 }],
      },
      now: '2026-03-01T09:30:00.000Z',
    })
    expect(saved.claims).toHaveLength(1)
    remote.fetchState.mockResolvedValueOnce(initial).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(saved)
    remote.sendAction.mockRejectedValueOnce(new RemoteError(status, 'submission failed'))
    remote.uploadEvidence.mockResolvedValue(undefined)
    render(
      <RemoteAppProvider session={session} runInOrder={(request) => request()} onExpired={vi.fn()} onSignOut={vi.fn()} onProblem={vi.fn()}>
        <PendingClaimHarness />
      </RemoteAppProvider>,
    )
    await user.click(await screen.findByRole('button', { name: 'Submit pending claim' }))
    await waitFor(() => expect(screen.getByTestId('pending-claim')).toHaveTextContent('claim'))
    await user.click(screen.getByRole('button', { name: 'Refresh pending claim' }))
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(3))
    if (uploads) {
      await waitFor(() => expect(screen.getByTestId('pending-claim')).toHaveTextContent('none'))
      expect(remote.uploadEvidence).toHaveBeenCalledTimes(1)
      expect(remote.uploadEvidence.mock.calls[0][3]).toBeInstanceOf(File)
    } else {
      expect(screen.getByTestId('pending-claim')).toHaveTextContent('claim')
      expect(remote.uploadEvidence).not.toHaveBeenCalled()
    }
    expect(remote.sendAction).toHaveBeenCalledTimes(1)
  })

  it('retains discard intent when checking an ambiguous claim fails, then removes files if it appears', async () => {
    const user = userEvent.setup()
    const quoted = appReducer(emptyState, {
      type: 'quote/created', id: 'quote-1', input: quoteInput, now: '2026-02-28T09:30:00.000Z',
    })
    const initial = appReducer(quoted, {
      type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now: '2026-02-28T09:30:00.000Z',
    })
    const saved = appReducer(initial, {
      type: 'claim/created',
      id: 'claim-uncertain',
      input: {
        policyNumber: 'ADV-AUTO-000001',
        incidentDate: '2026-03-01',
        description: 'The car was damaged in a collision on the road.',
        amountClaimed: 500,
        attachments: [{ id: 'file-1', name: 'receipt.txt', type: 'text/plain', size: 7 }],
      },
      now: '2026-03-01T09:30:00.000Z',
    })
    remote.fetchState.mockResolvedValueOnce(initial)
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockResolvedValueOnce(saved)
    remote.sendAction.mockRejectedValueOnce(new RemoteError(503, 'server unavailable'))
    remote.discardEvidence.mockResolvedValue(undefined)
    render(
      <RemoteAppProvider session={session} runInOrder={(request) => request()} onExpired={vi.fn()} onSignOut={vi.fn()} onProblem={vi.fn()}>
        <PendingClaimHarness />
      </RemoteAppProvider>,
    )
    await user.click(await screen.findByRole('button', { name: 'Submit pending claim' }))
    await waitFor(() => expect(screen.getByTestId('pending-claim')).toHaveTextContent('claim'))

    const fetchesBeforeDiscard = remote.fetchState.mock.calls.length
    await user.click(screen.getByRole('button', { name: 'Discard pending claim' }))
    await waitFor(() => expect(remote.fetchState.mock.calls.length).toBeGreaterThan(fetchesBeforeDiscard))
    expect(screen.getByTestId('pending-claim')).toHaveTextContent('claim')
    expect(remote.discardEvidence).not.toHaveBeenCalled()

    const fetchesBeforeRetry = remote.fetchState.mock.calls.length
    await user.click(screen.getByRole('button', { name: 'Refresh pending claim' }))
    await waitFor(() => expect(remote.fetchState.mock.calls.length).toBeGreaterThan(fetchesBeforeRetry))
    await waitFor(() => expect(remote.discardEvidence).toHaveBeenCalledOnce())
    expect(remote.discardEvidence).toHaveBeenCalledWith(session, 'claim-uncertain', 'file-1')
    expect(remote.uploadEvidence).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTestId('pending-claim')).toHaveTextContent('none'))
  })

  it('keeps files retryable if an upload fails after late claim reconciliation', async () => {
    const user = userEvent.setup()
    const quoted = appReducer(emptyState, {
      type: 'quote/created', id: 'quote-1', input: quoteInput, now: '2026-02-28T09:30:00.000Z',
    })
    const initial = appReducer(quoted, {
      type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now: '2026-02-28T09:30:00.000Z',
    })
    const saved = appReducer(initial, {
      type: 'claim/created', id: 'claim-uncertain',
      input: {
        policyNumber: 'ADV-AUTO-000001', incidentDate: '2026-03-01',
        description: 'The car was damaged in a collision on the road.', amountClaimed: 500,
        attachments: [{ id: 'file-1', name: 'receipt.txt', type: 'text/plain', size: 7 }],
      },
      now: '2026-03-01T09:30:00.000Z',
    })
    remote.fetchState.mockResolvedValueOnce(initial).mockResolvedValueOnce(initial).mockResolvedValue(saved)
    remote.sendAction.mockRejectedValueOnce(new RemoteError(0, 'response lost'))
    remote.uploadEvidence.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined)
    render(
      <RemoteAppProvider session={session} runInOrder={(request) => request()} onExpired={vi.fn()} onSignOut={vi.fn()} onProblem={vi.fn()}>
        <PendingClaimHarness />
      </RemoteAppProvider>,
    )
    await user.click(await screen.findByRole('button', { name: 'Submit pending claim' }))
    await waitFor(() => expect(screen.getByTestId('pending-claim')).toHaveTextContent('claim'))
    await user.click(screen.getByRole('button', { name: 'Refresh pending claim' }))
    await waitFor(() => expect(screen.getByTestId('pending-claim')).toHaveTextContent('file'))
    await user.click(screen.getByRole('button', { name: 'Retry pending files' }))
    await waitFor(() => expect(screen.getByTestId('pending-claim')).toHaveTextContent('none'))
    expect(remote.uploadEvidence).toHaveBeenCalledTimes(2)
    expect(remote.uploadEvidence.mock.calls[0][3]).toBe(remote.uploadEvidence.mock.calls[1][3])
  })

  it.each([
    { status: 409, conflicting: false },
    { status: 422, conflicting: false },
    { status: 0, conflicting: true },
  ])('does not acknowledge a conflicting claim or a definite refusal ($status, $conflicting)', async ({ status, conflicting }) => {
    const user = userEvent.setup()
    const quoted = appReducer(emptyState, {
      type: 'quote/created', id: 'quote-1', input: quoteInput, now: '2026-02-28T09:30:00.000Z',
    })
    const initial = appReducer(quoted, {
      type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now: '2026-02-28T09:30:00.000Z',
    })
    const saved = appReducer(initial, {
      type: 'claim/created',
      id: 'claim-uncertain',
      input: {
        policyNumber: 'ADV-AUTO-000001',
        incidentDate: '2026-03-01',
        description: 'The car was damaged in a collision on the road.',
        amountClaimed: conflicting ? 600 : 500,
        attachments: [],
      },
      now: '2026-03-01T09:30:00.000Z',
    })
    expect(saved.claims).toHaveLength(1)
    remote.fetchState.mockResolvedValueOnce(initial).mockResolvedValueOnce(saved)
    remote.sendAction.mockRejectedValueOnce(new RemoteError(status, 'refused'))
    renderRemote()
    await waitFor(() => expect(remote.fetchState).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: 'Acknowledge uncertain claim' }))
    await waitFor(() =>
      expect(screen.getByTestId('acknowledgement')).toHaveTextContent('rejected'),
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

  it('submits a server-valid adjustment despite a stale local premium', async () => {
    const user = userEvent.setup()
    const quoted = appReducer(emptyState, {
      type: 'quote/created',
      id: 'quote-1',
      input: quoteInput,
      now: '2026-01-01T00:00:00.000Z',
    })
    const serverBefore = appReducer(quoted, {
      type: 'quote/accepted',
      id: 'policy-1',
      quoteId: 'quote-1',
      now: '2026-01-01T00:00:00.000Z',
    })
    const localBefore = {
      ...serverBefore,
      policies: serverBefore.policies.map((policy) => ({
        ...policy,
        premium: { ...policy.premium, total: 1, monthly: 1 },
      })),
    }
    const now = '2026-03-01T09:30:00.000Z'
    const change = { sumInsured: 2000 }
    const agreedPreview = previewAdjustment(serverBefore.policies[0], change, {
      now: new Date(now),
      settings: serverBefore.settings,
      claims: serverBefore.claims,
      existingPolicies: 0,
    })
    const action: AppAction = {
      type: 'policy/adjusted',
      id: 'change-1',
      policyId: 'policy-1',
      change,
      now,
      agreedPreview,
    }
    expect(appReducer(localBefore, action)).toBe(localBefore)
    const serverAfter = appReducer(serverBefore, action)
    expect(serverAfter.policies[0].sumInsured).toBe(2000)
    remote.fetchState.mockResolvedValueOnce(localBefore).mockResolvedValueOnce(serverAfter)
    remote.sendAction.mockResolvedValue(undefined)

    render(
      <RemoteAppProvider
        session={session}
        runInOrder={(request) => request()}
        onExpired={vi.fn()}
        onSignOut={vi.fn()}
        onProblem={vi.fn()}
      >
        <AdjustmentHarness action={action} />
      </RemoteAppProvider>,
    )
    await user.click(await screen.findByRole('button', { name: 'Confirm adjustment' }))

    await waitFor(() =>
      expect(screen.getByTestId('adjustment-result')).toHaveTextContent('acknowledged'),
    )
    expect(remote.sendAction).toHaveBeenCalledWith(session, {
      method: 'POST',
      path: `/policies/${serverBefore.policies[0].policyNumber}/adjustments`,
      json: { ...change, id: 'change-1', agreedPreview },
    })
    expect(screen.getByTestId('policy-sum-insured')).toHaveTextContent('2000')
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
      'Your online session has ended. Sign in again on the account page to continue.',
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
