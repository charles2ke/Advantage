import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ClaimDraft } from '../src/domain/assistant'
import { ClaimDraftScopeProvider } from '../src/state/ClaimDraftScopeProvider'
import { useClaimDraft } from '../src/state/claimDraft'
import { EvidenceContext } from '../src/state/EvidenceContext'
import { usePendingEvidence } from '../src/state/pendingEvidence'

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

  it('retains pending files across a lock of the same account but clears its draft', async () => {
    let reject!: (error: Error) => void
    const claim = new Promise<void>((_resolve, fail) => { reject = fail })
    function PendingConsumer() {
      const { pending, save } = usePendingEvidence()
      return (
        <>
          <Consumer />
          <span data-testid="pending-file">{pending[0]?.files[0]?.file?.name ?? ''}</span>
          <span data-testid="pending-failure">{pending[0]?.failure ?? ''}</span>
          <button type="button" onClick={() => {
            const file = new File(['receipt'], 'receipt.txt')
            save('claim-1', [{
              attachment: { id: 'file-1', name: file.name, size: file.size, type: file.type },
              file,
            }], claim)
          }}>Start pending claim</button>
        </>
      )
    }
    const tree = (status: string, account: string) => (
      <ClaimDraftScopeProvider scope={`local:${status}:${account}`} pendingScope={`local:${account}`}>
        <PendingConsumer />
      </ClaimDraftScopeProvider>
    )
    const view = render(tree('unlocked', 'account-a'))
    fireEvent.click(screen.getByRole('button', { name: 'Set draft' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start pending claim' }))
    view.rerender(tree('locked', 'account-a'))
    expect(screen.getByText('none')).toBeInTheDocument()
    expect(screen.getByTestId('pending-file')).toHaveTextContent('receipt.txt')
    await act(async () => reject(new Error('Claim failed')))
    view.rerender(tree('unlocked', 'account-a'))
    expect(screen.getByTestId('pending-file')).toHaveTextContent('receipt.txt')
    expect(screen.getByTestId('pending-failure')).toHaveTextContent('claim')
    view.rerender(tree('unlocked', 'account-b'))
    expect(screen.getByTestId('pending-file')).toBeEmptyDOMElement()
  })

  it('retains pending files across password rewrapping in the same account', () => {
    function PendingConsumer() {
      const { pending, save } = usePendingEvidence()
      return (
        <>
          <span data-testid="pending-file">{pending[0]?.files[0]?.file?.name ?? ''}</span>
          <button type="button" onClick={() => {
            const file = new File(['receipt'], 'receipt.txt')
            save('claim-1', [{
              attachment: { id: 'file-1', name: file.name, size: file.size, type: file.type },
              file,
            }])
          }}>Start pending claim</button>
        </>
      )
    }
    const tree = (accountScope: string, pendingAccount: string) => (
      <ClaimDraftScopeProvider
        scope={`local:unlocked:${accountScope}`}
        pendingScope={`local:${pendingAccount}`}
      >
        <PendingConsumer />
      </ClaimDraftScopeProvider>
    )
    const view = render(tree('account-a:salt-a', 'account-a'))
    fireEvent.click(screen.getByRole('button', { name: 'Start pending claim' }))
    expect(screen.getByTestId('pending-file')).toHaveTextContent('receipt.txt')

    view.rerender(tree('account-a:salt-b', 'account-a'))
    expect(screen.getByTestId('pending-file')).toHaveTextContent('receipt.txt')

    view.rerender(tree('account-b:salt-b', 'account-b'))
    expect(screen.getByTestId('pending-file')).toBeEmptyDOMElement()
  })

  it('preserves the page while isolating pending files and ignoring old scope completions', async () => {
    let acknowledge!: () => void
    const claim = new Promise<void>((resolve) => { acknowledge = resolve })
    const upload = vi.fn().mockResolvedValue(undefined)
    const evidence = { save: upload, read: async () => null, keepOnly: async () => undefined }
    function PendingConsumer() {
      const { pending, save } = usePendingEvidence()
      return (
        <>
          <input aria-label="Page value" defaultValue="initial" />
          <span data-testid="pending-count">{pending.length}</span>
          <button type="button" onClick={() => {
            const file = new File(['receipt'], 'receipt.txt')
            save('claim-1', [{
              attachment: { id: 'file-1', name: file.name, size: file.size, type: file.type },
              file,
            }], claim)
          }}>Start pending claim</button>
        </>
      )
    }
    const tree = (scope: string) => (
      <EvidenceContext.Provider value={evidence}>
        <ClaimDraftScopeProvider scope={scope}>
          <PendingConsumer />
        </ClaimDraftScopeProvider>
      </EvidenceContext.Provider>
    )
    const rendered = render(tree('account-a'))
    const input = screen.getByLabelText('Page value')
    fireEvent.change(input, { target: { value: 'preserved' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start pending claim' }))
    expect(screen.getByTestId('pending-count')).toHaveTextContent('1')

    rendered.rerender(tree('account-b'))
    expect(screen.getByLabelText('Page value')).toBe(input)
    expect(input).toHaveValue('preserved')
    expect(screen.getByTestId('pending-count')).toHaveTextContent('0')
    rendered.rerender(tree('account-a'))
    await act(async () => acknowledge())
    expect(screen.getByTestId('pending-count')).toHaveTextContent('0')
    expect(upload).not.toHaveBeenCalled()
  })
})
