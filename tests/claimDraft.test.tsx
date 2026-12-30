import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { ClaimDraft } from '../src/domain/assistant'
import { ClaimDraftScopeProvider } from '../src/state/ClaimDraftScopeProvider'
import { useClaimDraft } from '../src/state/claimDraft'

const draft: ClaimDraft = {
  policyNumber: 'ADV-AUTO-000001',
  incidentDate: '2026-03-19',
  description: 'Someone hit the rear bumper in a car park.',
  amountClaimed: '1250.50',
}
const draftFixture = draft

function Consumer() {
  const { draft, setDraft } = useClaimDraft()
  return (
    <>
      <span>{draft?.policyNumber ?? 'none'}</span>
      <button type="button" onClick={() => setDraft(draft ? null : draftFixture)}>
        Set draft
      </button>
    </>
  )
}

describe('claim draft scope', () => {
  it('keeps a draft only inside the matching provider scope', () => {
    const view = render(
      <ClaimDraftScopeProvider scope="local:unlocked:account-a:salt-a">
        <Consumer />
      </ClaimDraftScopeProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Set draft' }))
    expect(screen.getByText(draft.policyNumber)).toBeInTheDocument()

    view.rerender(
      <ClaimDraftScopeProvider scope="remote:https://server.example:token-b">
        <Consumer />
      </ClaimDraftScopeProvider>,
    )
    expect(screen.getByText('none')).toBeInTheDocument()
  })

  it('isolates simultaneous provider trees', () => {
    render(
      <>
        <ClaimDraftScopeProvider scope="local:account-a">
          <Consumer />
        </ClaimDraftScopeProvider>
        <ClaimDraftScopeProvider scope="local:account-b">
          <Consumer />
        </ClaimDraftScopeProvider>
      </>,
    )

    const buttons = screen.getAllByRole('button', { name: 'Set draft' })
    fireEvent.click(buttons[0])
    expect(screen.getAllByText(draft.policyNumber)).toHaveLength(1)
  })
})
