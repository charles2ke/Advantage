import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { OnlineAccount } from '../src/pages/OnlineAccount'
import { Providers } from '../src/state/Providers'
import { usePendingEvidence } from '../src/state/pendingEvidence'
import { SESSION_KEY, signIn } from '../src/state/remote'
import { useRemote } from '../src/state/RemoteContext'
import { emptyState } from '../src/state/storage'

const original = {
  url: 'https://server.example',
  token: 'old-token',
  expiresAt: '2099-01-01T00:00:00.000Z',
  customerId: 'customer-a',
  name: 'Sam',
  email: 'sam@example.com',
}

function Harness() {
  const { pending, save } = usePendingEvidence()
  const { session, problem } = useRemote()
  const file = new File(['receipt'], 'receipt.txt', { type: 'text/plain' })
  const files = [{ attachment: { id: 'file-1', name: file.name, type: file.type, size: file.size }, file }]
  return (
    <>
      <OnlineAccount />
      <output data-testid="token">{session?.token}</output>
      <output data-testid="pending-file">{pending[0]?.files[0]?.file?.name ?? ''}</output>
      <output data-testid="pending-status">{pending[0]?.failure ?? ''}</output>
      <output data-testid="problem">{problem ?? ''}</output>
      <button type="button" onClick={() => save('claim-1', files)}>Save file</button>
      <button type="button" onClick={() => save('claim-1', pending[0].files)}>Retry file</button>
    </>
  )
}

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

async function setup(customerId: string, legacy = false) {
  const requests: { url: string; method: string; authorization: string | undefined; body: BodyInit | null | undefined }[] = []
  let expired = false
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const authorization = (init?.headers as Record<string, string> | undefined)?.Authorization
    requests.push({ url, method, authorization, body: init?.body })
    if (url.endsWith('/api/session') && method === 'POST') {
      return Response.json({
        token: 'new-token',
        expiresAt: original.expiresAt,
        customer: { id: customerId, name: 'Sam', email: original.email },
      }, { status: 201 })
    }
    if (url.endsWith('/api/session') && method === 'DELETE') {
      return new Response(null, { status: 204 })
    }
    if (url.endsWith('/api/state')) {
      return expired && authorization === ['Bearer', original.token].join(' ')
        ? Response.json({ errors: ['Expired'] }, { status: 401 })
        : Response.json({ state: emptyState })
    }
    if (url.includes('/evidence/')) {
      if (authorization === ['Bearer', original.token].join(' ')) {
        expired = true
        return Response.json({ errors: ['Expired'] }, { status: 401 })
      }
      return new Response(null, { status: 204 })
    }
    throw new Error(`Unexpected request: ${method} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({
    ...original,
    customerId: legacy ? undefined : original.customerId,
  }))
  const user = userEvent.setup()
  render(<Providers><Harness /></Providers>)
  await screen.findByRole('button', { name: 'Save file' })
  await user.click(screen.getByRole('button', { name: 'Save file' }))
  await waitFor(() => expect(screen.getByTestId('pending-file')).toHaveTextContent('receipt.txt'))
  await waitFor(() => expect(screen.getByTestId('pending-status')).toHaveTextContent('file'))
  return { user, requests }
}

it('retains failed files across verified reauthentication and retries with the new token', async () => {
  const { user, requests } = await setup('customer-a')
  document.dispatchEvent(new Event('visibilitychange'))
  await waitFor(() => expect(screen.getByTestId('problem')).toHaveTextContent('session has ended'))
  await user.type(screen.getByLabelText('Online password to sign in again'), 'correct password')
  await user.click(screen.getByRole('button', { name: 'Sign in again' }))
  await screen.findByText(/Signed in again\. Return to Claims/)
  expect(screen.getByTestId('pending-file')).toHaveTextContent('receipt.txt')
  expect(screen.getByTestId('token')).toHaveTextContent('new-token')

  await user.click(screen.getByRole('button', { name: 'Retry file' }))
  await waitFor(() => expect(screen.getByTestId('pending-file')).toBeEmptyDOMElement())
  expect(requests.filter((request) => request.url.includes('/evidence/')).map((request) => request.authorization))
    .toEqual([['Bearer', original.token].join(' '), ['Bearer', 'new-token'].join(' ')])
  const uploads = requests.filter((request) => request.url.includes('/evidence/'))
  expect(uploads[1].body).toBe(uploads[0].body)
})

it('keeps an expired legacy session and its file without guessing its identity', async () => {
  const { user, requests } = await setup('customer-a', true)
  await user.type(screen.getByLabelText('Online password to sign in again'), 'correct password')
  await user.click(screen.getByRole('button', { name: 'Sign in again' }))
  await screen.findByText(/older session has no verified customer ID/i)
  expect(screen.getByTestId('pending-file')).toHaveTextContent('receipt.txt')
  expect(screen.getByTestId('token')).toHaveTextContent('old-token')
  expect(requests.some((request) => request.method === 'POST' && request.url.endsWith('/api/session'))).toBe(false)
})

it('rejects another customer and keeps the original session and pending file', async () => {
  const { user, requests } = await setup('customer-b')
  await user.type(screen.getByLabelText('Online password to sign in again'), 'correct password')
  await user.click(screen.getByRole('button', { name: 'Sign in again' }))
  await screen.findByText(/signed-in account does not match/i)
  expect(screen.getByTestId('pending-file')).toHaveTextContent('receipt.txt')
  expect(screen.getByTestId('token')).toHaveTextContent('old-token')
  await waitFor(() => expect(requests.some((request) =>
    request.method === 'DELETE' && request.authorization === ['Bearer', 'new-token'].join(' '),
  )).toBe(true))
  expect(requests.filter((request) => request.url.includes('/evidence/'))).toHaveLength(1)
})

it('retains the server customer ID returned by authentication', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    token: 'new-token',
    expiresAt: original.expiresAt,
    customer: { id: 'customer-a', name: 'Sam', email: original.email },
  }, { status: 201 })))
  expect((await signIn(original.url, original.email, 'password')).customerId).toBe('customer-a')
})
