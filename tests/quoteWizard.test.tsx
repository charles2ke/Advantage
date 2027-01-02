import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { QuoteWizard } from '../src/components/QuoteWizard'
import { getProduct } from '../src/domain/catalog'
import { AppContext } from '../src/state/AppContext'
import { appReducer, type AppAction } from '../src/state/appReducer'
import { RemoteError } from '../src/state/remote'
import { emptyState } from '../src/state/storage'

function deferred() {
  let resolve!: () => void
  let reject!: (reason: Error) => void
  const promise = new Promise<void>((success, failure) => {
    resolve = success
    reject = failure
  })
  return { promise, resolve, reject }
}

function Harness({
  submit,
  deferRefresh = false,
  refreshIncludes = () => true,
}: {
  submit: (action: AppAction) => Promise<void>
  deferRefresh?: boolean
  refreshIncludes?: () => boolean
}) {
  const [state, setState] = useState(emptyState)
  const savedAction = useRef<AppAction | null>(null)

  return (
    <AppContext.Provider
      value={{
        state,
        dispatch: (action) => setState((current) => appReducer(current, action)),
        dispatchAndWait: async (action) => {
          savedAction.current = action
          await submit(action)
          if (!deferRefresh) setState((current) => appReducer(current, action))
        },
        refreshError: null,
        retryRefresh: async () => {
          const action = savedAction.current
          if (action && refreshIncludes()) setState((current) => appReducer(current, action))
          return true
        },
        saveFailed: false,
        replaceAndSave: async () => false,
      }}
    >
      <QuoteWizard product={getProduct('auto')} />
    </AppContext.Provider>
  )
}

async function fillQuote(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('Full name'), 'Alex Turner')
  await user.type(screen.getByLabelText('Email address'), 'alex@example.com')
  await user.type(screen.getByLabelText('Date of birth'), '1986-01-01')
  await user.type(screen.getByLabelText('Postcode'), 'M1 2AB')
  await user.click(screen.getByRole('button', { name: 'Continue to cover' }))
  await user.selectOptions(screen.getByLabelText('How is the vehicle used?'), 'social')
  await user.selectOptions(screen.getByLabelText('Claims in the last 5 years'), 'none')
  await user.selectOptions(screen.getByLabelText('Overnight parking'), 'driveway')
  await user.click(screen.getByLabelText(/Breakdown assistance/))
}

describe('quote creation', () => {
  it('waits for creation and prevents duplicate submissions or edits', async () => {
    const user = userEvent.setup()
    const pending = deferred()
    const submit = vi.fn(() => pending.promise)
    render(<Harness submit={submit} />)
    await fillQuote(user)

    await user.click(screen.getByRole('button', { name: 'See my price' }))
    expect(screen.getByRole('heading', { name: 'Choose your cover' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Creating your quote…' })).toBeDisabled()
    expect(screen.getByLabelText('Vehicle value')).toBeDisabled()
    expect(screen.getByRole('button', { name: /completed, go back/ })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Creating your quote…' }))
    expect(submit).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('heading', { name: 'Your quote is ready' })).not.toBeInTheDocument()

    await act(async () => pending.resolve())
    expect(await screen.findByRole('heading', { name: 'Your quote is ready' })).toBeInTheDocument()
  })

  it('keeps entered details and allows a retry after rejection', async () => {
    const user = userEvent.setup()
    const pending = deferred()
    const submit = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(undefined)
    render(<Harness submit={submit} />)
    await fillQuote(user)
    await user.click(screen.getByRole('button', { name: 'See my price' }))
    await act(async () => pending.reject(new RemoteError(422, 'Invalid quote')))

    expect(screen.getByRole('alert')).toHaveTextContent('Invalid quote')
    expect(screen.getByLabelText('How is the vehicle used?')).toHaveValue('social')
    expect(screen.getByLabelText(/Breakdown assistance/)).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByLabelText('Full name')).toHaveValue('Alex Turner')
    expect(screen.getByLabelText('Postcode')).toHaveValue('M1 2AB')
    await user.click(screen.getByRole('button', { name: 'Continue to cover' }))
    await user.click(screen.getByRole('button', { name: 'See my price' }))
    expect(await screen.findByRole('heading', { name: 'Your quote is ready' })).toBeInTheDocument()
    expect(submit).toHaveBeenCalledTimes(2)
    expect(submit.mock.calls[1][0]).toMatchObject({
      type: 'quote/created',
      input: {
        applicant: { fullName: 'Alex Turner', postcode: 'M1 2AB' },
        coverageIds: ['breakdown'],
        riskAnswers: { usage: 'social', claims: 'none', parking: 'driveway' },
      },
    })
  })

  it('waits for saved priced details and refreshes instead of submitting another quote', async () => {
    const user = userEvent.setup()
    const submit = vi.fn().mockResolvedValue(undefined)
    render(<Harness submit={submit} deferRefresh />)
    await fillQuote(user)
    await user.click(screen.getByRole('button', { name: 'See my price' }))

    expect(await screen.findByText(/priced details are not yet available/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'See my price' })).toBeDisabled()
    expect(screen.getByLabelText(/Breakdown assistance/)).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Retry loading quote' }))
    expect(await screen.findByRole('heading', { name: 'Your quote is ready' })).toBeInTheDocument()
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it.each([0, 408, 503])('keeps an uncertain quote locked after status %s until reconciled by ID', async (status) => {
    const user = userEvent.setup()
    const submit = vi.fn()
      .mockRejectedValueOnce(new RemoteError(status, 'Connection lost'))
      .mockResolvedValueOnce(undefined)
    const refreshIncludes = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    render(<Harness submit={submit} refreshIncludes={refreshIncludes} />)
    await fillQuote(user)
    await user.click(screen.getByRole('button', { name: 'See my price' }))

    expect(await screen.findByText(/could not confirm whether your quote was created/)).toBeInTheDocument()
    expect(screen.getByLabelText(/Breakdown assistance/)).toBeChecked()
    expect(screen.getByRole('button', { name: 'See my price' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Retry loading quote' }))
    expect(screen.getByRole('button', { name: 'See my price' })).toBeDisabled()
    expect(submit).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'Retry loading quote' }))
    expect(await screen.findByRole('heading', { name: 'Your quote is ready' })).toBeInTheDocument()
    expect(submit).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'Change my cover' }))
    expect(screen.getByLabelText(/Breakdown assistance/)).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'See my price' }))
    expect(await screen.findByRole('heading', { name: 'Your quote is ready' })).toBeInTheDocument()
    expect(submit).toHaveBeenCalledTimes(2)
    expect(submit.mock.calls[1][0].id).not.toBe(submit.mock.calls[0][0].id)
  })

  it('retries an uncertain request with its original ID and input', async () => {
    const user = userEvent.setup()
    const submit = vi.fn()
      .mockRejectedValueOnce(new RemoteError(0, 'Connection lost'))
      .mockResolvedValueOnce(undefined)
    render(<Harness submit={submit} />)
    await fillQuote(user)
    await user.click(screen.getByRole('button', { name: 'See my price' }))
    await user.click(await screen.findByRole('button', { name: 'Retry same quote request' }))

    expect(await screen.findByRole('heading', { name: 'Your quote is ready' })).toBeInTheDocument()
    expect(submit).toHaveBeenCalledTimes(2)
    expect(submit.mock.calls[1][0]).toEqual(submit.mock.calls[0][0])
  })

  it('reconciles a duplicate-ID retry after a lost response', async () => {
    const user = userEvent.setup()
    const submit = vi.fn()
      .mockRejectedValueOnce(new RemoteError(0, 'Connection lost'))
      .mockRejectedValueOnce(new RemoteError(409, 'There is already a record with this id.'))
    render(<Harness submit={submit} />)
    await fillQuote(user)
    await user.click(screen.getByRole('button', { name: 'See my price' }))
    await user.click(await screen.findByRole('button', { name: 'Retry same quote request' }))

    expect(await screen.findByRole('heading', { name: 'Your quote is ready' })).toBeInTheDocument()
    expect(submit).toHaveBeenCalledTimes(2)
    expect(submit.mock.calls[1][0]).toEqual(submit.mock.calls[0][0])
  })
})
