import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App'
import { Providers } from '../src/state/Providers'
import { emptyState, STORAGE_KEY } from '../src/state/storage'

const remote = vi.hoisted(() => ({
  signIn: vi.fn(),
  fetchState: vi.fn(),
  signOut: vi.fn(),
}))

vi.mock('../src/state/remote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/remote')>()
  return {
    ...actual,
    signIn: remote.signIn,
    fetchState: remote.fetchState,
    signOut: remote.signOut,
  }
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  window.location.hash = '/'
  vi.restoreAllMocks()
  remote.signIn.mockReset()
  remote.fetchState.mockReset()
  remote.signOut.mockReset()
})

describe('switching from local records to an online account', () => {
  it('saves unsaved local changes before switching, and blocks the switch if saving fails', async () => {
    const user = userEvent.setup()
    const originalSetItem = Storage.prototype.setItem
    let storageFull = false
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === STORAGE_KEY && storageFull) {
        throw new DOMException('Full', 'QuotaExceededError')
      }
      originalSetItem.call(this, key, value)
    })
    remote.signIn.mockResolvedValue({
      token: 'online-token',
      url: 'http://localhost:8787',
      expiresAt: '2027-01-01T00:00:00.000Z',
      name: 'Sam',
      email: 'sam@example.com',
    })
    remote.fetchState.mockResolvedValue(emptyState)
    remote.signOut.mockResolvedValue(undefined)

    window.location.hash = '/admin'
    render(
      <Providers>
        <App />
      </Providers>,
    )
    await user.clear(screen.getByLabelText('Platform name'))
    await user.type(screen.getByLabelText('Platform name'), 'Updated Cover')
    storageFull = true
    await user.click(screen.getByRole('button', { name: 'Save settings' }))
    await screen.findByText(/latest changes could not be saved/i)

    await user.click(screen.getByRole('link', { name: 'Account' }))
    await user.click(screen.getByRole('button', { name: 'Sign in online' }))
    await user.type(screen.getByLabelText('Server address'), 'http://localhost:8787')
    await user.type(screen.getByLabelText('Online email'), 'sam@example.com')
    await user.type(screen.getByLabelText('Online password'), 'correct horse battery')
    await user.click(screen.getByRole('button', { name: 'Sign in', exact: true }))

    expect(await screen.findByText(/local changes could not be saved/i)).toBeInTheDocument()
    expect(remote.signIn).not.toHaveBeenCalled()
    expect(screen.getAllByRole('banner')[0]).toHaveTextContent('Updated Cover')

    storageFull = false
    await user.click(screen.getByRole('button', { name: 'Sign in', exact: true }))
    await screen.findByText(/Signed in as sam@example\.com/)
    expect(remote.signIn).toHaveBeenCalledOnce()
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).settings.brandName).toBe('Updated Cover')

    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(screen.getAllByRole('banner')[0]).toHaveTextContent('Updated Cover'))
  })
})
