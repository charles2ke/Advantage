import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { useApp } from '../src/state/AppContext'
import { usePendingEvidence } from '../src/state/pendingEvidence'
import { Providers } from '../src/state/Providers'
import { useRemote } from '../src/state/RemoteContext'
import { SESSION_KEY } from '../src/state/remote'
import { appReducer } from '../src/state/appReducer'
import { emptyState } from '../src/state/storage'
import type { QuoteInput } from '../src/domain/types'

const remote = vi.hoisted(() => ({
  fetchState: vi.fn(),
  sendAction: vi.fn(),
  signOut: vi.fn(),
  uploadEvidence: vi.fn(),
}))

vi.mock('../src/state/remote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/remote')>()
  return { ...actual, ...remote }
})

const quote: QuoteInput = {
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
  const { dispatchAndWait } = useApp()
  const { pending, save } = usePendingEvidence()
  const { signOut, problem } = useRemote()
  return (
    <>
      <button type="button" onClick={() => {
        const file = new File(['receipt'], 'receipt.txt', { type: 'text/plain' })
        const attachment = { id: 'file-1', name: file.name, type: file.type, size: file.size }
        const claim = dispatchAndWait({
          type: 'claim/created',
          id: 'claim-1',
          now: new Date().toISOString(),
          input: {
            policyNumber: 'ADV-AUTO-000001',
            incidentDate: new Date().toISOString().slice(0, 10),
            description: 'The car was damaged in a collision.',
            amountClaimed: 1200,
            attachments: [attachment],
          },
        })
        save('claim-1', [{ attachment, file }], claim)
      }}>Submit claim</button>
      <button type="button" onClick={() => void signOut()}>Sign out</button>
      {problem && <p>{problem}</p>}
      <output data-testid="pending-count">{pending.length}</output>
      {pending.map((item) => !item.saving && item.failure === 'file' && (
        <button key={item.claimId} type="button" onClick={() => save(item.claimId, item.files)}>
          Retry files
        </button>
      ))}
    </>
  )
}

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  vi.resetAllMocks()
})

it('keeps the session and original file through claim acknowledgement and a failed upload', async () => {
  const user = userEvent.setup()
  const now = new Date().toISOString()
  const state = [
    { type: 'quote/created', id: 'quote-1', input: quote, now } as const,
    { type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now } as const,
  ].reduce(appReducer, emptyState)
  let acknowledge!: () => void
  const claim = new Promise<void>((resolve) => { acknowledge = resolve })
  remote.fetchState.mockResolvedValue(state)
  remote.sendAction.mockReturnValue(claim)
  remote.uploadEvidence.mockRejectedValueOnce(new Error('Upload failed')).mockResolvedValue(undefined)
  remote.signOut.mockResolvedValue(undefined)
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({
    url: 'http://localhost:8787',
    token: 'token',
    expiresAt: '2099-01-01T00:00:00.000Z',
    name: 'Alex',
    email: 'alex@example.com',
  }))

  render(<Providers><Harness /></Providers>)
  await screen.findByRole('button', { name: 'Submit claim' })
  await user.click(screen.getByRole('button', { name: 'Submit claim' }))
  await user.click(screen.getByRole('button', { name: 'Sign out' }))
  expect(remote.signOut).not.toHaveBeenCalled()
  expect(remote.uploadEvidence).not.toHaveBeenCalled()
  expect(screen.getByText(/still being saved or need attention/i)).toBeInTheDocument()

  acknowledge()
  await screen.findByRole('button', { name: 'Retry files' })
  await user.click(screen.getByRole('button', { name: 'Sign out' }))
  expect(remote.signOut).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Retry files' }))
  await waitFor(() => expect(remote.uploadEvidence).toHaveBeenCalledTimes(2))
  expect(remote.uploadEvidence.mock.calls[1][3]).toBe(remote.uploadEvidence.mock.calls[0][3])
  await waitFor(() => expect(screen.getByTestId('pending-count')).toHaveTextContent('0'))
  await user.click(screen.getByRole('button', { name: 'Sign out' }))
  await waitFor(() => expect(remote.signOut).toHaveBeenCalledOnce())
})
