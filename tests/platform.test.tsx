import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App'
import { MS_PER_DAY } from '../src/domain/dates'
import { formatCurrency } from '../src/domain/format'
import { setFormatLocale } from '../src/domain/format'
import type { PaymentFrequency, QuoteInput } from '../src/domain/types'
import { appReducer, type AppAction } from '../src/state/appReducer'
import { AppProvider } from '../src/state/AppProvider'
import { AppContext } from '../src/state/AppContext'
import { RemoteContext } from '../src/state/RemoteContext'
import * as remoteApi from '../src/state/remote'
import { ClaimDraftScopeProvider } from '../src/state/ClaimDraftScopeProvider'
import { EvidenceContext } from '../src/state/EvidenceContext'
import { PendingEvidenceProvider } from '../src/state/PendingEvidenceProvider'
import { emptyState, loadState, saveState } from '../src/state/storage'
import { AdditionalPeopleFields } from '../src/components/AdditionalPeopleFields'
import { getProduct } from '../src/domain/catalog'
import { NotificationsPage } from '../src/pages/NotificationsPage'
import { PolicySchedulePage } from '../src/pages/PolicySchedulePage'
import { PaymentsPage } from '../src/pages/PaymentsPage'
import { PolicyChangePage } from '../src/pages/PolicyChangePage'
import { ProofPage } from '../src/pages/ProofPage'
import { adjustPolicy, type AdjustmentPreview } from '../src/domain/adjustments'
import { defaultSettings } from '../src/domain/settings'

const today = new Date().toISOString().slice(0, 10)

afterEach(() => {
  vi.restoreAllMocks()
  setFormatLocale('en-GB')
})

function daysAgo(days: number): string {
  return new Date(Date.now() - days * MS_PER_DAY).toISOString()
}

function quote(id: string, when: string, patch: Partial<QuoteInput> = {}): AppAction {
  return {
    type: 'quote/created',
    id,
    now: when,
    input: {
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
      ...patch,
    },
  }
}

function buy(when: string, frequency: PaymentFrequency = 'annual'): AppAction[] {
  return [quote('q1', when), { type: 'quote/accepted', id: 'p1', quoteId: 'q1', now: when, frequency }]
}

function open(actions: AppAction[], path: string) {
  saveState(actions.reduce(appReducer, emptyState), localStorage)
  window.location.hash = path
  return render(
    <AppProvider>
      <App />
    </AppProvider>,
  )
}

const number = 'ADV-AUTO-000001'

describe('payments', () => {
  it('shows missed instalments and records paying them', async () => {
    const user = userEvent.setup()
    open(buy(daysAgo(45), 'monthly'), '/payments')

    expect(screen.getByText('Missed')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /^Pay £/ }))

    expect(screen.queryByText('Missed')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(/recorded/)
    const [first, second, third] = loadState(localStorage).policies[0].billing!.instalments
    expect([first.paidAt, second.paidAt, third.paidAt].map(Boolean)).toEqual([true, true, false])
  })

  it('keeps only the last four digits of a payment method', async () => {
    const user = userEvent.setup()
    open(buy(daysAgo(1)), '/payments')

    await user.click(screen.getByRole('button', { name: 'Add a payment method' }))
    await user.selectOptions(screen.getByLabelText('Payment method'), 'card')
    await user.type(screen.getByLabelText('Last four digits'), '42')
    await user.click(screen.getByRole('button', { name: 'Save payment method' }))
    expect(screen.getByRole('alert')).toHaveTextContent(/last four digits/)

    await user.type(screen.getByLabelText('Last four digits'), '4299')
    await user.click(screen.getByRole('button', { name: 'Save payment method' }))
    expect(loadState(localStorage).policies[0].paymentMethod).toEqual({ type: 'card', lastFour: '4242' })
  })
})

describe('changing a policy', () => {
  it('shows a validation error instead of previewing a non-positive anchored motor premium', async () => {
    const user = userEvent.setup()
    const state = buy(daysAgo(30)).reduce(appReducer, emptyState)
    const policy = state.policies[0]
    saveState(
      {
        ...state,
        policies: [
          { ...policy, premium: { ...policy.premium, total: 1, monthly: 1 } },
        ],
      },
      localStorage,
    )
    window.location.hash = `/policies/${number}/change`
    render(
      <AppProvider>
        <App />
      </AppProvider>,
    )

    await user.click(screen.getByRole('button', { name: /Adjust how much/ }))
    await user.clear(screen.getByLabelText('Vehicle value'))
    await user.type(screen.getByLabelText('Vehicle value'), '2000')
    await user.click(screen.getByRole('button', { name: 'See what this costs' }))

    expect(screen.getByRole('alert')).toHaveTextContent(
      'This change would make the premium for a period of cover non-positive and cannot be made.',
    )
    expect(loadState(localStorage).policies[0].sumInsured).toBe(20000)
  })

  it('lets remote pricing override a stale local premium and clears a previous preview error', async () => {
    const user = userEvent.setup()
    const state = buy(daysAgo(30)).reduce(appReducer, emptyState)
    const policy = state.policies[0]
    saveState(
      {
        ...state,
        policies: [
          { ...policy, premium: { ...policy.premium, total: 1, monthly: 1 } },
        ],
      },
      localStorage,
    )
    const authoritativePreview: AdjustmentPreview = {
      effectiveDate: new Date(Date.now() + MS_PER_DAY).toISOString(),
      changes: [],
      periods: [],
      currentPremium: policy.premium,
      newPremium: policy.premium,
      adjustment: 4,
      amount: 4,
      refundWithheld: false,
    }
    const pricing = vi
      .spyOn(remoteApi, 'previewPolicyAdjustment')
      .mockRejectedValueOnce(new Error('The server could not preview this change.'))
      .mockResolvedValueOnce(authoritativePreview)
    window.location.hash = `/policies/${number}/change`
    render(
      <RemoteContext.Provider
        value={{
          session: {
            url: 'https://api.example.com',
            token: 'session-token',
            expiresAt: '2027-01-01T00:00:00.000Z',
            name: 'Alex Turner',
            email: 'alex@example.com',
          },
          problem: null,
          dismissProblem: vi.fn(),
          signIn: async () => undefined,
          register: async () => undefined,
          signOut: async () => undefined,
          reauthenticate: async () => undefined,
          changePassword: async () => undefined,
        }}
      >
        <AppProvider>
          <App />
        </AppProvider>
      </RemoteContext.Provider>,
    )

    await user.click(screen.getByRole('button', { name: /Adjust how much/ }))
    await user.clear(screen.getByLabelText('Vehicle value'))
    await user.type(screen.getByLabelText('Vehicle value'), '2000')
    await user.click(screen.getByRole('button', { name: 'See what this costs' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The server could not preview this change.',
    )

    await user.click(screen.getByRole('button', { name: 'See what this costs' }))
    await waitFor(() => expect(pricing).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByTestId('change-amount')).toHaveTextContent('You pay £4.00 more')
  })

  it('shows the price first, and records the change on the schedule once confirmed', async () => {
    const user = userEvent.setup()
    open(buy(daysAgo(30), 'monthly'), `/policies/${number}/change`)

    await user.click(screen.getByRole('button', { name: /Adjust how much/ }))
    await user.click(screen.getByRole('button', { name: 'See what this costs' }))
    expect(screen.getByRole('alert')).toBeInTheDocument()

    await user.clear(screen.getByLabelText('Vehicle value'))
    await user.type(screen.getByLabelText('Vehicle value'), '30000')
    await user.click(screen.getByRole('button', { name: 'See what this costs' }))
    expect(screen.getByTestId('change-amount')).toHaveTextContent(/You pay £[\d.]+ more/)
    expect(loadState(localStorage).policies[0].sumInsured).toBe(20000)

    await user.click(screen.getByRole('button', { name: 'Confirm the change' }))
    expect(loadState(localStorage).policies[0].sumInsured).toBe(30000)
    await user.click(screen.getByRole('button', { name: 'See the updated schedule' }))
    expect(screen.getByText(/£20,000 → £30,000/)).toBeInTheDocument()
    const endorsement = loadState(localStorage).policies[0].endorsements![0]
    expect(endorsement.chargedAmount).toBeGreaterThan(endorsement.adjustment)
    expect(
      within(
        screen.getByRole('heading', { name: 'Changes made during the policy' }).closest('section')!,
      ).getByText(formatCurrency(endorsement.chargedAmount!)),
    ).toBeInTheDocument()
  })

  it('adds a named driver', async () => {
    const user = userEvent.setup()
    open(buy(daysAgo(30)), `/policies/${number}/change`)

    await user.click(screen.getByRole('button', { name: /Add or remove a named driver/ }))
    await user.click(screen.getByRole('button', { name: 'Add a named driver' }))
    await user.type(screen.getByLabelText('Name of named driver 1'), 'Jo Lee')
    await user.type(screen.getByLabelText('Birth date of named driver 1'), '1990-05-05')
    await user.click(screen.getByRole('button', { name: 'See what this costs' }))
    await user.click(screen.getByRole('button', { name: 'Confirm the change' }))

    expect(loadState(localStorage).policies[0].additionalPeople).toEqual([
      { fullName: 'Jo Lee', dateOfBirth: '1990-05-05' },
    ])
  })

  it('refuses a cancelled policy', () => {
    open(
      [...buy(daysAgo(30)), { type: 'policy/cancelled', policyId: 'p1', now: daysAgo(1) }],
      `/policies/${number}/change`,
    )
    expect(screen.getByRole('alert')).toHaveTextContent(/only an active policy/i)
  })
})

describe('periods of cover', () => {
  it('shows current terms separately from an early renewal period', () => {
    const state = [
      ...buy(daysAgo(350)),
      { type: 'policy/renewed', policyId: 'p1', now: daysAgo(1) } as const,
    ].reduce(appReducer, emptyState)
    const policy = state.policies[0]
    policy.previousPeriods![0].sumInsured = 20000
    policy.sumInsured = 30000
    saveState(state, localStorage)
    window.location.hash = `/policies/${number}/schedule`
    render(
      <AppProvider>
        <App />
      </AppProvider>,
    )

    const cover = screen.getByRole('heading', { name: 'Cover' }).closest('section')!
    expect(within(cover).getByText('£20,000')).toBeInTheDocument()
    const future = screen.getByRole('heading', { name: 'Future cover' }).closest('section')!
    expect(future).toHaveTextContent('£30,000')
    expect(future).toHaveTextContent('Until then, the current period above remains in force.')
  })

  it('shows in-force terms and coverage gaps instead of early-renewal terms on the policy card', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-30T12:00:00Z'))
      const actions: AppAction[] = [
        quote('q1', '2026-01-01T12:00:00Z', {
          productId: 'home',
          sumInsured: 100_000,
          coverageIds: [],
          riskAnswers: { propertyType: 'terraced', security: 'locks', floodRisk: 'low' },
        }),
        {
          type: 'quote/accepted',
          id: 'p1',
          quoteId: 'q1',
          now: '2026-01-01T12:00:00Z',
          frequency: 'annual',
        },
        { type: 'policy/renewed', policyId: 'p1', now: '2026-12-20T12:00:00Z' },
      ]
      const state = actions.reduce(appReducer, emptyState)
      const policy = state.policies[0]
      const nextState = {
        ...state,
        policies: [
          {
            ...policy,
            sumInsured: 300_000,
            coverageIds: ['accidental'],
          },
        ],
      }
      saveState(nextState, localStorage)
      window.location.hash = '/policies'
      render(
        <AppProvider>
          <App />
        </AppProvider>,
      )

      const card = screen.getByText(policy.policyNumber).closest('article')!
      fireEvent.click(within(card).getByRole('button', { name: 'View details' }))

      expect(within(card).getByText('£100,000')).toBeInTheDocument()
      expect(within(card).queryByText('£300,000')).not.toBeInTheDocument()
      expect(within(card).getByText(/may be too little for a house/i)).toBeInTheDocument()
      expect(within(card).getByText(/accidents at home are not covered/i)).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('still takes a claim for an incident before an early renewal', async () => {
    const user = userEvent.setup()
    open(
      [...buy(daysAgo(350)), { type: 'policy/renewed', policyId: 'p1', now: daysAgo(1) }],
      '/claims',
    )
    await user.selectOptions(screen.getByLabelText('Policy'), number)
    await user.type(screen.getByLabelText(/date of the incident/i), daysAgo(10).slice(0, 10))
    await user.type(screen.getByLabelText(/what happened/i), 'Hit from behind while waiting at lights.')
    await user.type(screen.getByLabelText(/amount claimed/i), '800')
    await user.click(screen.getByRole('button', { name: /submit claim/i }))

    expect(screen.getByText(/CLM-000001 submitted/)).toBeInTheDocument()
  })

  it('shows the in-force period and terms on the schedule before a future change and early renewal', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-30T12:00:00Z'))
      const state = [
        ...buy('2026-01-01T12:00:00Z'),
        { type: 'policy/renewed', policyId: 'p1', now: '2026-12-20T12:00:00Z' } as AppAction,
      ].reduce(appReducer, emptyState)
      const changed = adjustPolicy(state.policies[0], { sumInsured: 30000 }, {
        id: 'change', now: new Date(), settings: defaultSettings, claims: [], existingPolicies: 0,
      })
      const value = {
        state: { ...state, policies: [changed] },
        dispatch: () => undefined,
        dispatchAndWait: async () => undefined,
        refreshError: null,
        retryRefresh: async () => true,
        saveFailed: false,
        replaceAndSave: async () => false,
      }
      const page = render(<AppContext.Provider value={value}><PolicySchedulePage policyNumber={number} /></AppContext.Provider>)
      const cover = screen.getByRole('heading', { name: 'Cover' }).closest('section')!
      expect(within(cover).getByText('£20,000')).toBeInTheDocument()
      expect(cover).toHaveTextContent('01 Jan 2026 – 01 Jan 2027')
      vi.setSystemTime(new Date('2026-12-31T12:00:00Z'))
      page.rerender(<AppContext.Provider value={value}><PolicySchedulePage policyNumber={number} /></AppContext.Provider>)
      expect(within(cover).getByText('£30,000')).toBeInTheDocument()
      vi.setSystemTime(new Date('2027-01-01T12:00:00Z'))
      page.rerender(<AppContext.Provider value={value}><PolicySchedulePage policyNumber={number} /></AppContext.Provider>)
      expect(cover).toHaveTextContent('01 Jan 2027 – 01 Jan 2028')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('claim files', () => {
  it('clears claim form data when the account scope changes', async () => {
    const state = buy(daysAgo(10)).reduce(appReducer, emptyState)
    window.location.hash = '/claims'
    const content = (scope: string) => (
      <AppContext.Provider
        value={{
          state,
          dispatch: () => undefined,
          dispatchAndWait: async () => undefined,
          refreshError: null,
          retryRefresh: async () => true,
          saveFailed: false,
          replaceAndSave: async () => false,
        }}
      >
        <ClaimDraftScopeProvider scope={scope}>
          <App />
        </ClaimDraftScopeProvider>
      </AppContext.Provider>
    )
    const view = render(content('account-a'))
    await userEvent.setup().type(screen.getByLabelText('What happened?'), 'Private incident')
    view.rerender(content('account-b'))
    expect(screen.getByLabelText('What happened?')).toHaveValue('')
  })

  it('reports the claim as submitted only once its files are kept', async () => {
    const user = userEvent.setup()
    saveState(buy(daysAgo(10)).reduce(appReducer, emptyState))
    window.location.hash = '/claims'
    let finish = () => {}
    const save = () => new Promise<void>((resolve) => (finish = resolve))
    render(
      <AppProvider>
        <EvidenceContext.Provider value={{ save, read: async () => null, keepOnly: async () => {} }}>
          <PendingEvidenceProvider scope="test:evidence">
            <App />
          </PendingEvidenceProvider>
        </EvidenceContext.Provider>
      </AppProvider>,
    )
    await user.selectOptions(screen.getByLabelText('Policy'), 'ADV-AUTO-000001')
    await user.type(screen.getByLabelText('Date of the incident'), daysAgo(1).slice(0, 10))
    await user.type(screen.getByLabelText('What happened?'), 'A stone cracked the windscreen.')
    await user.type(screen.getByLabelText('Amount claimed'), '300')
    await user.upload(
      screen.getByLabelText(/Photos and documents/),
      new File(['Nothing to read here'], 'note.txt', { type: 'text/plain' }),
    )
    await user.click(screen.getByRole('button', { name: 'Submit claim' }))

    expect(await screen.findByText(/Saving the photos and documents of claim CLM-000001/)).toBeVisible()
    expect(screen.queryByText(/CLM-000001 submitted/)).not.toBeInTheDocument()
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)

    finish()
    expect(await screen.findByText(/CLM-000001 submitted/)).toBeVisible()
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
  })
})

describe('alerts', () => {
  it('lists what needs attention and remembers what was dismissed', async () => {
    const user = userEvent.setup()
    const { unmount } = open(
      [...buy(daysAgo(350)), quote('q2', daysAgo(28))],
      '/alerts',
    )
    expect(screen.getAllByRole('button', { name: /^Open:/ })).toHaveLength(2)
    expect(screen.getByRole('link', { name: 'Alerts (2)' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Dismiss all' }))
    expect(screen.getByText(/You are up to date/)).toBeInTheDocument()
    unmount()
    render(
      <AppProvider>
        <App />
      </AppProvider>,
    )
    expect(screen.getByText(/You are up to date/)).toBeInTheDocument()
  })

  it('batches dismiss-all dispatches within the server id limit', async () => {
    const actions = Array.from({ length: 205 }, (_, index) => quote(`q${index}`, daysAgo(28)))
    const state = actions.reduce(appReducer, emptyState)
    const dispatchAndWait = vi.fn().mockResolvedValue(undefined)
    render(
      <AppContext.Provider
        value={{
          state,
          dispatch: vi.fn(),
          dispatchAndWait,
          refreshError: null,
          retryRefresh: async () => true,
          saveFailed: false,
          replaceAndSave: async () => false,
        }}
      >
        <NotificationsPage />
      </AppContext.Provider>,
    )
    await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss all' }))
    await waitFor(() => expect(dispatchAndWait).toHaveBeenCalledTimes(3))
    const batches = dispatchAndWait.mock.calls.map(([action]) => action.ids as string[])
    expect(batches.map((batch) => batch.length)).toEqual([100, 100, 5])
    expect(new Set(batches.flat()).size).toBe(205)
  })

  it('dismisses all 205 alerts through the local provider', async () => {
    const actions = Array.from({ length: 205 }, (_, index) => quote(`q${index}`, daysAgo(28)))
    open(actions, '/alerts')

    await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss all' }))
    await screen.findByText(/You are up to date/)
    await waitFor(() => expect(loadState(localStorage).dismissedNotifications).toHaveLength(205))
  })
})

describe('comparing quotes', () => {
  it('shows saved quotes in one table', async () => {
    const user = userEvent.setup()
    open(
      [
        quote('q1', daysAgo(2)),
        quote('q2', daysAgo(1), { excess: 1000, coverageIds: ['breakdown'] }),
      ],
      '/compare',
    )
    const table = screen.getByRole('table')
    const excess = within(table).getByRole('row', { name: /^Excess/ })
    expect(within(excess).getAllByRole('cell').map((cell) => cell.textContent).sort()).toEqual([
      '£1,000',
      '£500',
    ])
    await user.click(screen.getAllByRole('checkbox')[0])
    expect(within(excess).getAllByRole('cell')).toHaveLength(1)
  })
})

describe('proof of insurance', () => {
  it('shows a card while the policy is active', () => {
    open(buy(daysAgo(30)), `/policies/${number}/proof`)
    const card = screen.getByRole('region', { name: 'Proof of insurance card' })
    expect(card).toHaveTextContent('Alex Turner')
    expect(card).toHaveTextContent(number)
    expect(card).toHaveTextContent(/no real cover/)
  })

  it('shows none for a policy that has ended', () => {
    open(buy(daysAgo(400)), `/policies/${number}/proof`)
    expect(screen.queryByRole('button', { name: 'Share proof' })).not.toBeInTheDocument()
  })

  it('keeps proof available until the exact expiry instant, then removes it', () => {
    const started = '2029-01-01T12:00:00.000Z'
    try {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2030-01-01T11:59:59.999Z'))
      const beforeExpiry = open(buy(started), `/policies/${number}/proof`)
      expect(screen.getByRole('button', { name: 'Share proof' })).toBeInTheDocument()
      beforeExpiry.unmount()

      vi.setSystemTime(new Date('2030-01-01T12:00:00.000Z'))
      open(buy(started), `/policies/${number}/proof`)
      expect(screen.queryByRole('button', { name: 'Share proof' })).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows proof until the exact expiry and not before cover begins', () => {
    vi.useFakeTimers()
    try {
      const state = buy('2026-01-01T12:00:00Z').reduce(appReducer, emptyState)
      const value = {
        state,
        dispatch: () => undefined,
        dispatchAndWait: async () => undefined,
        refreshError: null,
        retryRefresh: async () => true,
        saveFailed: false,
        replaceAndSave: async () => false,
      }
      const content = <AppContext.Provider value={value}><ProofPage policyNumber={number} /></AppContext.Provider>
      vi.setSystemTime(new Date('2026-01-01T11:59:59Z'))
      const page = render(content)
      expect(screen.queryByRole('region', { name: 'Proof of insurance card' })).not.toBeInTheDocument()
      vi.setSystemTime(new Date('2027-01-01T11:59:59Z'))
      page.rerender(<AppContext.Provider value={value}><ProofPage policyNumber={number} /></AppContext.Provider>)
      expect(screen.getByRole('region', { name: 'Proof of insurance card' })).toBeInTheDocument()
      vi.setSystemTime(new Date('2027-01-01T12:00:00Z'))
      page.rerender(<AppContext.Provider value={value}><ProofPage policyNumber={number} /></AppContext.Provider>)
      expect(screen.queryByRole('region', { name: 'Proof of insurance card' })).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('assistant', () => {
  it('fills in the claim form for the customer to check and send', async () => {
    const user = userEvent.setup()
    open(buy(daysAgo(30)), '/assistant')
    const say = async (text: string) => {
      await user.type(screen.getByLabelText('Your message'), `${text}{Enter}`)
    }
    await user.click(screen.getByRole('button', { name: 'Make a claim' }))
    await say('today')
    await say('Hit from behind while waiting at the lights.')
    await say('650')
    await user.click(within(screen.getByRole('log')).getByRole('button'))

    expect(screen.getByLabelText('Policy')).toHaveValue(number)
    expect(screen.getByLabelText(/date of the incident/i)).toHaveValue(today)
    expect(screen.getByLabelText(/amount claimed/i)).toHaveValue(650)
    expect(loadState(localStorage).claims).toHaveLength(0)
    await user.click(screen.getByRole('button', { name: /submit claim/i }))
    expect(loadState(localStorage).claims).toHaveLength(1)
  })

  it('uses the claim draft from the clicked reply after two claim conversations', async () => {
    const user = userEvent.setup()
    open(buy(daysAgo(30)), '/assistant')
    const say = async (text: string) => {
      await user.type(screen.getByLabelText('Your message'), `${text}{Enter}`)
    }

    await user.click(screen.getByRole('button', { name: 'Make a claim' }))
    await say('today')
    await say('Hit from behind while waiting at the lights.')
    await say('650')

    await say('Make a claim')
    await say('today')
    await say('A stone cracked the windscreen while I was driving.')
    await say('1200')

    const replies = within(screen.getByRole('log')).getAllByRole('button')
    expect(replies).toHaveLength(2)
    await user.click(replies[0])

    expect(screen.getByLabelText(/what happened/i)).toHaveValue(
      'Hit from behind while waiting at the lights.',
    )
    expect(screen.getByLabelText(/amount claimed/i)).toHaveValue(650)
    expect(loadState(localStorage).claims).toHaveLength(0)
  })
})

describe('quotes', () => {
  it('describes zero loading without promising that added people cannot change price', () => {
    render(
      <AdditionalPeopleFields product={getProduct('home')} people={[]} onChange={() => undefined} />,
    )

    expect(screen.getByText(/no separate per-person loading/i)).toBeInTheDocument()
    expect(screen.queryByText(/this does not change the price/i)).not.toBeInTheDocument()
  })

  it('shows a bundle saving, gaps in cover and the monthly choice before buying', async () => {
    const user = userEvent.setup()
    open([], '/quote/home')
    await user.type(screen.getByLabelText(/full name/i), 'Alex Turner')
    await user.type(screen.getByLabelText(/email address/i), 'alex@example.com')
    await user.type(screen.getByLabelText('Date of birth'), '1986-01-01')
    await user.type(screen.getByLabelText('Postcode'), 'M1 2AB')
    await user.click(screen.getByRole('button', { name: /continue to cover/i }))
    await user.selectOptions(screen.getByLabelText(/property type/i), 'terraced')
    for (const select of screen.getAllByRole('combobox')) {
      if (!(select as HTMLSelectElement).value) {
        await user.selectOptions(select, (select as HTMLSelectElement).options[1].value)
      }
    }
    await user.click(screen.getByRole('button', { name: /see my price/i }))

    expect(screen.getAllByText(/save about £/i).length).toBeGreaterThan(0)
    expect(screen.getByText(/accidents at home are not covered/i)).toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: /month/i }))
    await user.click(screen.getByRole('button', { name: /buy this policy/i }))
    expect(loadState(localStorage).policies[0].billing?.frequency).toBe('monthly')
  })
})

describe('markets', () => {
  it('suggests the name of the tax used in the chosen market', async () => {
    const user = userEvent.setup()
    open([], '/admin')
    const market = screen.getByLabelText<HTMLSelectElement>('Market')
    const other = [...market.options].find((option) => option.value !== 'GB')!
    await user.selectOptions(market, other.value)
    await user.click(screen.getByRole('button', { name: 'Save settings' }))

    const { settings } = loadState(localStorage)
    expect(settings.market).toBe(other.value)
    expect(settings.taxLabel).not.toBe(emptyState.settings.taxLabel)
  })
})

describe('acknowledged account mutations', () => {
  it('keeps policy-change inputs and blocks duplicate confirmation when saving fails', async () => {
    const user = userEvent.setup()
    const state = buy(daysAgo(30)).reduce(appReducer, emptyState)
    let rejectAcknowledgement!: (reason: Error) => void
    const pending = new Promise<void>((_resolve, reject) => {
      rejectAcknowledgement = reject
    })
    const dispatchAndWait = vi.fn(() => pending)

    render(
      <AppContext.Provider
        value={{
          state,
          dispatch: () => undefined,
          dispatchAndWait,
          refreshError: null,
          retryRefresh: async () => true,
          saveFailed: false,
          replaceAndSave: async () => false,
        }}
      >
        <PolicyChangePage policyNumber={number} />
      </AppContext.Provider>,
    )

    await user.click(screen.getByRole('button', { name: /Adjust how much/ }))
    await user.clear(screen.getByLabelText('Vehicle value'))
    await user.type(screen.getByLabelText('Vehicle value'), '30000')
    await user.click(screen.getByRole('button', { name: 'See what this costs' }))
    const confirm = screen.getByRole('button', { name: 'Confirm the change' })
    await user.click(confirm)

    await waitFor(() => expect(dispatchAndWait).toHaveBeenCalledOnce())
    expect(confirm).toBeDisabled()
    expect(screen.getByLabelText('Vehicle value')).toBeDisabled()
    await user.click(confirm)
    expect(dispatchAndWait).toHaveBeenCalledOnce()

    rejectAcknowledgement(new Error('The server refused the change.'))
    expect(await screen.findByText('The server refused the change.')).toBeInTheDocument()
    expect(screen.getByLabelText('Vehicle value')).toHaveValue(30000)
    expect(screen.getByLabelText('Vehicle value')).toBeEnabled()
    expect(screen.queryByText('Your policy has been changed.')).not.toBeInTheDocument()
  })

  it('does not announce a payment until acknowledged and retains the due payment on failure', async () => {
    const user = userEvent.setup()
    const state = buy(daysAgo(45), 'monthly').reduce(appReducer, emptyState)
    let rejectAcknowledgement!: (reason: Error) => void
    const pending = new Promise<void>((_resolve, reject) => {
      rejectAcknowledgement = reject
    })
    const dispatchAndWait = vi.fn(() => pending)

    render(
      <AppContext.Provider
        value={{
          state,
          dispatch: () => undefined,
          dispatchAndWait,
          refreshError: null,
          retryRefresh: async () => true,
          saveFailed: false,
          replaceAndSave: async () => false,
        }}
      >
        <PaymentsPage />
      </AppContext.Provider>,
    )

    const payButtons = screen.getAllByRole('button', { name: /^Pay £/ })
    const pay = payButtons[0]
    await user.click(pay)
    await waitFor(() => expect(dispatchAndWait).toHaveBeenCalledOnce())
    expect(pay).toBeDisabled()
    await user.click(pay)
    expect(dispatchAndWait).toHaveBeenCalledOnce()

    rejectAcknowledgement(new Error('The payment was not accepted.'))
    expect(await screen.findByText('The payment was not accepted.')).toBeInTheDocument()
    expect(screen.queryByText(/Payment of .* recorded\./)).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /^Pay £/ })).toHaveLength(payButtons.length)
  })

  it('retains a payment-method draft when its save is rejected', async () => {
    const user = userEvent.setup()
    const state = buy(daysAgo(1)).reduce(appReducer, emptyState)
    let rejectAcknowledgement!: (reason: Error) => void
    const pending = new Promise<void>((_resolve, reject) => {
      rejectAcknowledgement = reject
    })
    const dispatchAndWait = vi.fn(() => pending)

    render(
      <AppContext.Provider
        value={{
          state,
          dispatch: () => undefined,
          dispatchAndWait,
          refreshError: null,
          retryRefresh: async () => true,
          saveFailed: false,
          replaceAndSave: async () => false,
        }}
      >
        <PaymentsPage />
      </AppContext.Provider>,
    )

    await user.click(screen.getByRole('button', { name: 'Add a payment method' }))
    await user.selectOptions(screen.getByLabelText('Payment method'), 'card')
    await user.type(screen.getByLabelText('Last four digits'), '4242')
    const save = screen.getByRole('button', { name: 'Save payment method' })
    await user.click(save)

    await waitFor(() => expect(dispatchAndWait).toHaveBeenCalledOnce())
    expect(save).toBeDisabled()
    expect(screen.getByLabelText('Last four digits')).toBeDisabled()

    rejectAcknowledgement(new Error('The payment method was not saved.'))
    expect(await screen.findByText('The payment method was not saved.')).toBeInTheDocument()
    expect(screen.getByLabelText('Last four digits')).toHaveValue('4242')
    expect(screen.getByLabelText('Last four digits')).toBeEnabled()
    expect(screen.queryByText('Payment method saved.')).not.toBeInTheDocument()
  })
})
