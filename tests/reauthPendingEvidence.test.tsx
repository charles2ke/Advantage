import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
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

async function setup(
  customerId: string,
  legacy = false,
  options: { token?: string; deleteStatus?: number } = {},
) {
  const requests: { url: string; method: string; authorization: string | undefined; body: BodyInit | null | undefined; storedToken?: string }[] = []
  let expired = false
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const authorization = (init?.headers as Record<string, string> | undefined)?.Authorization
    requests.push({ url, method, authorization, body: init?.body, storedToken: JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? 'null')?.token })
    if (url.endsWith('/api/session') && method === 'POST') {
      return Response.json({
        token: options.token ?? 'new-token',
        expiresAt: original.expiresAt,
        customer: { id: customerId, name: 'Sam', email: original.email },
      }, { status: 201 })
    }
    if (url.endsWith('/api/session') && method === 'DELETE') {
      return new Response(null, { status: options.deleteStatus ?? 204 })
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
  const revocations = requests.filter((request) => request.method === 'DELETE' && request.url.endsWith('/api/session'))
  expect(revocations).toHaveLength(1)
  expect(revocations[0]).toMatchObject({ authorization: ['Bearer', original.token].join(' '), storedToken: 'new-token' })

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
  expect(requests.some((request) => request.method === 'DELETE' && request.authorization === ['Bearer', original.token].join(' '))).toBe(false)
})

it('keeps the replacement and pending files when revoking the old session fails', async () => {
  const { user, requests } = await setup('customer-a', false, { deleteStatus: 500 })
  await user.type(screen.getByLabelText('Online password to sign in again'), 'correct password')
  await user.click(screen.getByRole('button', { name: 'Sign in again' }))
  await screen.findByText(/Signed in again\. Return to Claims/)
  expect(screen.getByTestId('token')).toHaveTextContent('new-token')
  expect(screen.getByTestId('pending-file')).toHaveTextContent('receipt.txt')
  expect(screen.getByTestId('problem')).toHaveTextContent(/previous online session could not be confirmed signed out/i)
  expect(screen.getByTestId('problem')).toHaveTextContent(/change that account’s password/i)
  expect(requests.filter((request) => request.method === 'DELETE').map((request) => request.authorization))
    .toEqual([['Bearer', original.token].join(' ')])
  await user.click(screen.getByRole('button', { name: 'Retry file' }))
  await waitFor(() => expect(screen.getByTestId('pending-file')).toBeEmptyDOMElement())
})

it('does not revoke the active session if the server returns the same token', async () => {
  const { user, requests } = await setup('customer-a', false, { token: original.token })
  await user.type(screen.getByLabelText('Online password to sign in again'), 'correct password')
  await user.click(screen.getByRole('button', { name: 'Sign in again' }))
  await screen.findByText(/Signed in again\. Return to Claims/)
  expect(requests.some((request) => request.method === 'DELETE')).toBe(false)
  expect(screen.getByTestId('token')).toHaveTextContent('old-token')
})

it('discards a replacement if the account is signed out while sign-in is pending', async () => {
  let resolveSignIn!: (response: Response) => void
  const signInResponse = new Promise<Response>((resolve) => { resolveSignIn = resolve })
  const deletes: string[] = []
  const result = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/api/state')) return Response.json({ state: emptyState })
    if (url.endsWith('/api/session') && init?.method === 'POST') return signInResponse
    if (url.endsWith('/api/session') && init?.method === 'DELETE') {
      deletes.push((init.headers as Record<string, string>).Authorization)
      return new Response(null, { status: 204 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }))
  function RaceHarness() {
    const { session, reauthenticate, signOut } = useRemote()
    return <>
      <output data-testid="race-token">{session?.token ?? 'none'}</output>
      <button onClick={() => void reauthenticate('password').then(() => result('success'), () => result('changed'))}>Reauthenticate</button>
      <button onClick={() => void signOut()}>Leave</button>
    </>
  }
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(original))
  const user = userEvent.setup()
  render(<Providers><RaceHarness /></Providers>)
  await user.click(await screen.findByRole('button', { name: 'Reauthenticate' }))
  await user.click(screen.getByRole('button', { name: 'Leave' }))
  await waitFor(() => expect(screen.getByTestId('race-token')).toHaveTextContent('none'))
  await act(async () => resolveSignIn(Response.json({
    token: 'new-token', expiresAt: original.expiresAt,
    customer: { id: original.customerId, name: original.name, email: original.email },
  }, { status: 201 })))
  await waitFor(() => expect(result).toHaveBeenCalledWith('changed'))
  expect(screen.getByTestId('race-token')).toHaveTextContent('none')
  expect(deletes).toEqual([['Bearer', original.token].join(' '), ['Bearer', 'new-token'].join(' ')])
})

it('does not restore a signed-out replacement when old-session revocation finishes late', async () => {
  let resolveDelete!: (response: Response) => void
  const deleteResponse = new Promise<Response>((resolve) => { resolveDelete = resolve })
  const deletes: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/api/state')) return Response.json({ state: emptyState })
    if (url.endsWith('/api/session') && init?.method === 'POST') {
      return Response.json({
        token: 'new-token', expiresAt: original.expiresAt,
        customer: { id: original.customerId, name: original.name, email: original.email },
      }, { status: 201 })
    }
    if (url.endsWith('/api/session') && init?.method === 'DELETE') {
      const authorization = (init.headers as Record<string, string>).Authorization
      deletes.push(authorization)
      return authorization === ['Bearer', original.token].join(' ')
        ? deleteResponse
        : new Response(null, { status: 204 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }))
  const completed = vi.fn()
  function RaceHarness() {
    const { session, problem, reauthenticate, signOut } = useRemote()
    return <>
      <output data-testid="race-token">{session?.token ?? 'none'}</output>
      <output data-testid="race-problem">{problem}</output>
      <button onClick={() => void reauthenticate('password').then(completed)}>Reauthenticate</button>
      <button onClick={() => void signOut()}>Leave</button>
    </>
  }
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(original))
  const user = userEvent.setup()
  render(<Providers><RaceHarness /></Providers>)
  await user.click(await screen.findByRole('button', { name: 'Reauthenticate' }))
  await waitFor(() => expect(deletes).toEqual([['Bearer', original.token].join(' ')]))
  expect(screen.getByTestId('race-token')).toHaveTextContent('new-token')
  await user.click(screen.getByRole('button', { name: 'Leave' }))
  await waitFor(() => expect(screen.getByTestId('race-token')).toHaveTextContent('none'))
  await act(async () => resolveDelete(new Response(null, { status: 500 })))
  await waitFor(() => expect(completed).toHaveBeenCalled())
  expect(screen.getByTestId('race-token')).toHaveTextContent('none')
  expect(sessionStorage.getItem(SESSION_KEY)).toBeNull()
  expect(screen.getByTestId('race-problem')).toHaveTextContent(/previous online session could not be confirmed signed out/i)
  expect(deletes).toEqual([['Bearer', original.token].join(' '), ['Bearer', 'new-token'].join(' ')])
})

it('does not replace a different server session that happens to use the old token', async () => {
  let resolveSignIn!: (response: Response) => void
  const signInResponse = new Promise<Response>((resolve) => { resolveSignIn = resolve })
  const deletes: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/api/state')) return Response.json({ state: emptyState })
    if (url.endsWith('/api/session') && init?.method === 'POST') {
      if (url.startsWith(original.url)) return signInResponse
      return Response.json({
        token: original.token, expiresAt: original.expiresAt,
        customer: { id: 'other', name: 'Other', email: 'other@example.com' },
      }, { status: 201 })
    }
    if (url.endsWith('/api/session') && init?.method === 'DELETE') {
      deletes.push((init.headers as Record<string, string>).Authorization)
      return new Response(null, { status: 204 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }))
  const result = vi.fn()
  function RaceHarness() {
    const { session, reauthenticate, signIn } = useRemote()
    return <>
      <output data-testid="race-url">{session?.url ?? 'none'}</output>
      <button onClick={() => void reauthenticate('password').then(() => result('success'), () => result('changed'))}>Reauthenticate</button>
      <button onClick={() => void signIn('https://other.example', 'other@example.com', 'password')}>Switch</button>
    </>
  }
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(original))
  const user = userEvent.setup()
  render(<Providers><RaceHarness /></Providers>)
  await user.click(await screen.findByRole('button', { name: 'Reauthenticate' }))
  await user.click(screen.getByRole('button', { name: 'Switch' }))
  await waitFor(() => expect(screen.getByTestId('race-url')).toHaveTextContent('https://other.example'))
  await act(async () => resolveSignIn(Response.json({
    token: 'new-token', expiresAt: original.expiresAt,
    customer: { id: original.customerId, name: original.name, email: original.email },
  }, { status: 201 })))
  await waitFor(() => expect(result).toHaveBeenCalledWith('changed'))
  expect(screen.getByTestId('race-url')).toHaveTextContent('https://other.example')
  expect(deletes).toEqual([['Bearer', 'new-token'].join(' ')])
})

it('retains the server customer ID returned by authentication', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    token: 'new-token',
    expiresAt: original.expiresAt,
    customer: { id: 'customer-a', name: 'Sam', email: original.email },
  }, { status: 201 })))
  expect((await signIn(original.url, original.email, 'password')).customerId).toBe('customer-a')
})
