import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ClaimsPage } from '../src/pages/ClaimsPage'
import { AppProvider } from '../src/state/AppProvider'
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

function renderClaimsPage() {
  const now = new Date()
  const state = [
    { type: 'quote/created', id: 'quote-1', input, now: now.toISOString() } as const,
    { type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now: now.toISOString() } as const,
  ].reduce(appReducer, emptyState)
  saveState(state, localStorage)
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
})
