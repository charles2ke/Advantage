import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ClaimsPage } from '../src/pages/ClaimsPage'
import { AppProvider } from '../src/state/AppProvider'
import { AppContext } from '../src/state/AppContext'
import { EvidenceContext } from '../src/state/EvidenceContext'
import { ClaimDraftScopeProvider } from '../src/state/ClaimDraftScopeProvider'
import { appReducer } from '../src/state/appReducer'
import { emptyState, saveState } from '../src/state/storage'
import type { QuoteInput } from '../src/domain/types'

const evidence = vi.hoisted(() => ({ save: vi.fn() }))

vi.mock('../src/state/evidence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/evidence')>()
  return {
    ...actual,
    saveEvidence: (...args: Parameters<typeof actual.saveEvidence>) => evidence.save(...args),
  }
})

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

function renderClaimsPage(market: 'GB' | 'US' = 'GB') {
  const now = new Date()
  const state = [
    { type: 'quote/created', id: 'quote-1', input, now: now.toISOString() } as const,
    { type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now: now.toISOString() } as const,
  ].reduce(appReducer, emptyState)
  saveState({ ...state, settings: { ...state.settings, market } }, localStorage)
  return render(
    <AppProvider>
      <ClaimsPage />
    </AppProvider>,
  )
}

async function submit(user: ReturnType<typeof userEvent.setup>) {
  await user.selectOptions(screen.getByLabelText('Policy'), 'ADV-AUTO-000001')
  await user.type(screen.getByLabelText('Date of the incident'), new Date().toISOString().slice(0, 10))
  await user.type(
    screen.getByLabelText('What happened?'),
    'The car was damaged in a collision on the road.',
  )
  await user.type(screen.getByLabelText('Amount claimed'), '1200')
  await user.click(screen.getByRole('button', { name: 'Submit claim' }))
}

describe('ClaimsPage evidence handling', () => {
  beforeEach(() => {
    evidence.save.mockReset().mockResolvedValue(undefined)
  })

  it('uses the configured market locale when reading an attachment', async () => {
    const user = userEvent.setup()
    renderClaimsPage('US')
    const file = new File(['Date of incident: 03/04/2026'], 'report.txt', { type: 'text/plain' })
    Object.defineProperty(file, 'text', { value: async () => 'Date of incident: 03/04/2026' })
    await user.upload(screen.getByLabelText(/photos and documents/i), file)
    await waitFor(() => expect(screen.getByLabelText('Date of the incident')).toHaveValue('2026-03-04'))
  })

  it('releases a removed file instead of saving it with the claim', async () => {
    const user = userEvent.setup()
    renderClaimsPage()
    const first = new File(['first'], 'first.txt', { type: 'text/plain' })
    const second = new File(['second'], 'second.txt', { type: 'text/plain' })
    await user.upload(screen.getByLabelText(/photos and documents/i), [first, second])
    await user.click(screen.getByRole('button', { name: 'Remove first.txt' }))
    await submit(user)

    await waitFor(() => expect(evidence.save).toHaveBeenCalledTimes(1))
    expect(evidence.save.mock.calls[0][1]).toBe(second)
    expect(screen.queryByText('first.txt')).not.toBeInTheDocument()
  })

  it('keeps a failed file pending and retries it on request', async () => {
    const user = userEvent.setup()
    let attempts = 0
    evidence.save.mockImplementation(async () => {
      attempts += 1
      if (attempts === 1) throw new Error('Storage unavailable')
    })
    renderClaimsPage()
    const file = new File(['receipt'], 'receipt.txt', { type: 'text/plain' })
    await user.upload(screen.getByLabelText(/photos and documents/i), file)
    await submit(user)

    const retry = await screen.findByRole('button', { name: 'Retry saving files' })
    const original = evidence.save.mock.calls[0][1]
    await user.click(retry)

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry saving files' })).toBeNull())
    expect(evidence.save).toHaveBeenCalledTimes(2)
    expect(evidence.save.mock.calls[1][1]).toBe(original)
    expect(within(screen.getByRole('status')).getByText(/Claim CLM-/)).toBeInTheDocument()
  })

  it('retains the claim and files after rejection, including across navigation', async () => {
    const user = userEvent.setup()
    const now = new Date().toISOString()
    const state = [
      { type: 'quote/created', id: 'quote-1', input, now } as const,
      { type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now } as const,
    ].reduce(appReducer, emptyState)
    let reject!: (error: Error) => void
    const claim = new Promise<void>((_resolve, fail) => { reject = fail })
    const upload = vi.fn().mockResolvedValue(undefined)
    const app = {
      state,
      dispatch: vi.fn(),
      dispatchAndWait: vi.fn(() => claim),
      refreshError: null,
      retryRefresh: async () => true,
      saveFailed: false,
      replaceAndSave: async () => false,
    }
    const store = { save: upload, read: async () => null, keepOnly: async () => undefined }
    const view = (show: boolean) => (
      <AppContext.Provider value={app}>
        <EvidenceContext.Provider value={store}>
          <ClaimDraftScopeProvider scope="remote:customer">
            {show ? <ClaimsPage /> : <p>Another page</p>}
          </ClaimDraftScopeProvider>
        </EvidenceContext.Provider>
      </AppContext.Provider>
    )
    const rendered = render(view(true))
    await user.upload(screen.getByLabelText(/photos and documents/i), new File(['receipt'], 'receipt.txt', { type: 'text/plain' }))
    await submit(user)
    rendered.rerender(view(false))
    await act(async () => reject(new Error('Claim rejected')))
    rendered.rerender(view(true))

    expect(await screen.findByText(/claim could not be confirmed/i)).toBeInTheDocument()
    expect(screen.getByLabelText('Policy')).toHaveValue('ADV-AUTO-000001')
    expect(screen.getByLabelText('What happened?')).toHaveValue('The car was damaged in a collision on the road.')
    expect(screen.getByLabelText('Amount claimed')).toHaveValue(1200)
    expect(screen.getByText('receipt.txt')).toBeInTheDocument()
    expect(upload).not.toHaveBeenCalled()
    expect(screen.queryByText(/claim .* submitted/i)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Discard unsaved files' }))
    expect(screen.getByRole('button', { name: 'Submit claim' })).toBeEnabled()
    expect(screen.getByLabelText('What happened?')).toHaveValue('The car was damaged in a collision on the road.')
    expect(screen.getByLabelText('Amount claimed')).toHaveValue(1200)
    expect(screen.queryByText('receipt.txt')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Submit claim' }))
    expect(app.dispatchAndWait).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ attachments: [] }) }),
    )
    expect(upload).not.toHaveBeenCalled()
  })
})
