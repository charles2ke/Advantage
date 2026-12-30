import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useReducer } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AdminPage } from '../src/pages/AdminPage'
import { ClaimsPage } from '../src/pages/ClaimsPage'
import type { QuoteInput } from '../src/domain/types'
import { AppProvider } from '../src/state/AppProvider'
import { appReducer } from '../src/state/appReducer'
import { createBackup } from '../src/state/backup'
import { EvidenceContext } from '../src/state/EvidenceContext'
import { PendingEvidenceProvider } from '../src/state/PendingEvidenceProvider'
import { usePendingEvidence } from '../src/state/pendingEvidence'
import { emptyState, saveState, STORAGE_KEY, UNREADABLE_STORAGE_KEY } from '../src/state/storage'

function EvidenceControls() {
  const { pending, save, discard, isDataReplacementInProgress } = usePendingEvidence()
  const [, forceRender] = useReducer((version: number) => version + 1, 0)
  return (
    <>
      <button type="button" onClick={forceRender}>Refresh controls</button>
      <button type="button" onClick={() => {
        const file = new File(['receipt'], 'receipt.txt', { type: 'text/plain' })
        save('claim-1', [{
          attachment: { id: 'file-1', name: file.name, type: file.type, size: file.size },
          file,
        }])
      }}>Start file save</button>
      <button type="button" onClick={() => discard('claim-1')}>Discard failed file</button>
      <output data-testid="pending">{pending.length}</output>
      <output data-testid="failure">{pending[0]?.failure ?? ''}</output>
      <output data-testid="replacing">{String(isDataReplacementInProgress())}</output>
    </>
  )
}

afterEach(() => {
  cleanup()
  localStorage.clear()
})

it.each(['restore', 'clear'] as const)(
  'blocks %s while evidence is saving or failed, and permits it after discard',
  async (operation) => {
    const user = userEvent.setup()
    let fail!: (error: Error) => void
    const saving = new Promise<void>((_resolve, reject) => { fail = reject })
    const keepOnly = vi.fn(async () => undefined)
    const initial = { ...emptyState, settings: { ...emptyState.settings, brandName: 'Original' } }
    saveState(initial, localStorage)
    localStorage.setItem(UNREADABLE_STORAGE_KEY, 'recovery copy')
    render(
      <AppProvider>
        <EvidenceContext.Provider value={{ save: () => saving, read: async () => null, keepOnly }}>
          <PendingEvidenceProvider scope="test">
            <EvidenceControls />
            <AdminPage />
          </PendingEvidenceProvider>
        </EvidenceContext.Provider>
      </AppProvider>,
    )
    await user.click(screen.getByRole('button', { name: 'Start file save' }))
    let action: HTMLElement
    if (operation === 'restore') {
      const backup = createBackup({ ...emptyState, settings: { ...emptyState.settings, brandName: 'Restored' } })
      await user.upload(screen.getByLabelText(/restore from a backup file/i), new File([backup], 'backup.json', { type: 'application/json' }))
      const confirm = await screen.findByRole('group', { name: /confirm restore/i })
      expect(confirm).toHaveTextContent(/stored claim photos and documents not referenced by the backup will be deleted/i)
      expect(confirm).toHaveTextContent(/backup does not contain the files themselves/i)
      action = within(confirm).getByRole('button', { name: 'Restore this backup' })
    } else {
      await user.click(screen.getByRole('button', { name: 'Clear all data' }))
      action = screen.getByRole('button', { name: 'Yes, clear all data' })
    }

    expect(action).toBeDisabled()
    expect(screen.getByText(/return to claims to retry or discard/i)).toBeInTheDocument()
    expect(localStorage.getItem(UNREADABLE_STORAGE_KEY)).toBe('recovery copy')
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).settings.brandName).toBe('Original')
    expect(keepOnly).not.toHaveBeenCalled()

    await act(async () => { fail(new Error('File save failed')) })
    await waitFor(() => expect(screen.getByTestId('failure')).toHaveTextContent('file'))
    expect(action).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Discard failed file' }))
    expect(action).toBeEnabled()
    await user.click(action)
    await waitFor(() => expect(keepOnly).toHaveBeenCalledOnce())
    if (operation === 'restore') {
      expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).settings.brandName).toBe('Restored')
    } else {
      expect(localStorage.getItem(UNREADABLE_STORAGE_KEY)).toBeNull()
    }
  },
)

it.each(['same', 'different'] as const)(
  'preserves unreadable data and claim files when clearing fails with a %s recovery copy',
  async (copy) => {
    const user = userEvent.setup()
    const original = '{"private":'
    const recovery = copy === 'same' ? original : '{"other":'
    localStorage.setItem(STORAGE_KEY, original)
    localStorage.setItem(UNREADABLE_STORAGE_KEY, recovery)
    const keepOnly = vi.fn(async () => undefined)
    const originalSetItem = Storage.prototype.setItem
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === STORAGE_KEY) {
        throw new DOMException('Full', 'QuotaExceededError')
      }
      originalSetItem.call(this, key, value)
    })
    try {
      render(
        <AppProvider>
          <EvidenceContext.Provider value={{ save: async () => undefined, read: async () => null, keepOnly }}>
            <PendingEvidenceProvider scope="test">
              <AdminPage />
            </PendingEvidenceProvider>
          </EvidenceContext.Provider>
        </AppProvider>,
      )
      await user.click(screen.getByRole('button', { name: 'Clear all data' }))
      await user.click(screen.getByRole('button', { name: 'Yes, clear all data' }))
      expect(await screen.findByText(/data could not be saved as cleared/i)).toBeInTheDocument()
      expect(localStorage.getItem(STORAGE_KEY)).toBe(original)
      expect(localStorage.getItem(UNREADABLE_STORAGE_KEY)).toBe(recovery)
      expect(keepOnly).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'Yes, clear all data' })).toBeEnabled()
      setItem.mockRestore()
      await user.click(screen.getByRole('button', { name: 'Yes, clear all data' }))
      await waitFor(() => expect(keepOnly).toHaveBeenCalledOnce())
      expect(localStorage.getItem(STORAGE_KEY)).not.toBe(original)
      expect(localStorage.getItem(UNREADABLE_STORAGE_KEY)).toBeNull()
    } finally {
      setItem.mockRestore()
    }
  },
)

it('holds the replacement guard until claim-file cleanup finishes', async () => {
  const user = userEvent.setup()
  let finishCleanup!: () => void
  const keepOnly = vi.fn(() => new Promise<void>((resolve) => { finishCleanup = resolve }))
  const now = new Date().toISOString()
  const input: QuoteInput = {
    productId: 'auto',
    applicant: { fullName: 'Alex Turner', email: 'alex@example.com', dateOfBirth: '1986-01-01', postcode: 'M1 2AB' },
    sumInsured: 20000, excess: 500, coverageIds: [],
    riskAnswers: { usage: 'social', claims: 'none', parking: 'driveway' }, existingPolicies: 0,
  }
  const state = [
    { type: 'quote/created', id: 'quote-1', now, input } as const,
    { type: 'quote/accepted', id: 'policy-1', quoteId: 'quote-1', now } as const,
  ].reduce(appReducer, emptyState)
  saveState(state, localStorage)
  render(
    <AppProvider>
      <EvidenceContext.Provider value={{ save: async () => undefined, read: async () => null, keepOnly }}>
        <PendingEvidenceProvider scope="test">
          <EvidenceControls />
          <AdminPage />
          <ClaimsPage />
        </PendingEvidenceProvider>
      </EvidenceContext.Provider>
    </AppProvider>,
  )
  await user.upload(screen.getByLabelText(/restore from a backup file/i), new File([createBackup(state)], 'backup.json', { type: 'application/json' }))
  const confirm = await screen.findByRole('group', { name: /confirm restore/i })
  await user.click(within(confirm).getByRole('button', { name: 'Restore this backup' }))
  await waitFor(() => expect(keepOnly).toHaveBeenCalledOnce())
  // Force a render of the controls while the asynchronous cleanup is in progress.
  await user.click(screen.getByRole('button', { name: 'Refresh controls' }))
  expect(screen.getByTestId('replacing')).toHaveTextContent('true')
  await user.click(screen.getByRole('button', { name: 'Submit claim' }))
  expect(screen.getByText(/wait for the data replacement to finish before submitting a claim/i)).toBeInTheDocument()
  await act(async () => { finishCleanup() })
  await user.click(screen.getByRole('button', { name: 'Refresh controls' }))
  expect(screen.getByTestId('replacing')).toHaveTextContent('false')
})
