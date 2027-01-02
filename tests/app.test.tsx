import 'fake-indexeddb/auto'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../src/App'
import { formatCurrency } from '../src/domain/format'
import type { Applicant, QuoteInput } from '../src/domain/types'
import { appReducer, type AppAction } from '../src/state/appReducer'
import { AppProvider } from '../src/state/AppProvider'
import { EvidenceContext } from '../src/state/EvidenceContext'
import { readEvidence } from '../src/state/evidence'
import { createBackup } from '../src/state/backup'
import {
  emptyState,
  saveState,
  STORAGE_KEY,
  UNREADABLE_STORAGE_KEY,
  type AppState,
} from '../src/state/storage'
import { resolveTheme, storedTheme, THEME_STORAGE_KEY } from '../src/theme'

const today = new Date().toISOString().slice(0, 10)
const DAY = 24 * 60 * 60 * 1000

function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY).toISOString()
}

function motorInput(applicant: Partial<Applicant> = {}): QuoteInput {
  return {
    productId: 'auto',
    applicant: {
      fullName: 'Alex Turner',
      email: 'alex@example.com',
      dateOfBirth: '1986-01-01',
      postcode: 'M1 2AB',
      ...applicant,
    },
    sumInsured: 20000,
    excess: 500,
    coverageIds: [],
    riskAnswers: { usage: 'social', claims: 'none', parking: 'driveway' },
    existingPolicies: 0,
  }
}

function buyPolicy(id: string, when: string, applicant?: Partial<Applicant>): AppAction[] {
  return [
    { type: 'quote/created', id: `quote-${id}`, input: motorInput(applicant), now: when },
    { type: 'quote/accepted', id, quoteId: `quote-${id}`, now: when },
  ]
}

function makeClaim(id: string, amountClaimed: number): AppAction {
  return {
    type: 'claim/created',
    id,
    input: {
      policyNumber: 'ADV-AUTO-000001',
      incidentDate: daysAgo(2).slice(0, 10),
      description: 'Rear ended at a set of traffic lights on the ring road.',
      amountClaimed,
    },
    now: new Date().toISOString(),
  }
}

function buildState(actions: AppAction[]): AppState {
  return actions.reduce(appReducer, emptyState)
}

/** Stores the data the app starts with and opens it on the given page. */
function seed(actions: AppAction[], path = '/'): AppState {
  const state = buildState(actions)
  saveState(state, localStorage)
  window.location.hash = path
  return state
}

function renderApp() {
  return render(
    <AppProvider>
      <App />
    </AppProvider>,
  )
}

async function buyMotorPolicy(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getAllByRole('button', { name: /get a quote/i })[0])
  await user.click(screen.getByRole('button', { name: /quote motor insurance/i }))

  await user.type(screen.getByLabelText(/full name/i), 'Alex Turner')
  await user.type(screen.getByLabelText(/email address/i), 'alex@example.com')
  await user.type(screen.getByLabelText(/date of birth/i), '1986-01-01')
  await user.type(screen.getByLabelText(/postcode/i), 'M1 2AB')
  await user.click(screen.getByRole('button', { name: /continue to cover/i }))

  await user.selectOptions(screen.getByLabelText(/how is the vehicle used/i), 'social')
  await user.selectOptions(screen.getByLabelText(/claims in the last 5 years/i), 'none')
  await user.selectOptions(screen.getByLabelText(/overnight parking/i), 'driveway')
  await user.click(screen.getByRole('button', { name: /see my price/i }))
  await user.click(await screen.findByRole('button', { name: /buy this policy/i }))
  expect(await screen.findByText(/is now active/i)).toBeInTheDocument()
}

describe('Advantage platform', () => {
  it('shows the product catalogue on the homepage', () => {
    renderApp()

    expect(screen.getByRole('heading', { name: /insurance that works/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Motor insurance' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Travel insurance' })).toBeInTheDocument()
  })

  it('switches to dark mode and remembers the choice', async () => {
    const user = userEvent.setup()
    const { unmount } = renderApp()

    const toggle = screen.getByRole('button', { name: 'Dark mode' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(document.documentElement.dataset.theme).toBe('light')

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark')

    unmount()
    renderApp()
    expect(screen.getByRole('button', { name: 'Dark mode' })).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement.dataset.theme).toBe('dark')
  })

  it.each([
    [false, 'light'],
    [true, 'dark'],
  ] as const)('uses the system theme when storage reads fail (dark: %s)', (matches, expected) => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })))
    const originalGetItem = Storage.prototype.getItem
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (key) {
      if (key === THEME_STORAGE_KEY) {
        throw new Error('Storage unavailable')
      }
      return originalGetItem.call(this, key)
    })

    try {
      expect(storedTheme()).toBeUndefined()
      expect(resolveTheme()).toBe(expected)
      renderApp()
      expect(document.documentElement.dataset.theme).toBe(expected)
    } finally {
      getItem.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('keeps a theme choice when storage writes fail', async () => {
    let onChange: (() => void) | undefined
    const query = {
      matches: false,
      addEventListener: (_type: string, listener: () => void) => {
        onChange = listener
      },
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList
    vi.stubGlobal('matchMedia', vi.fn(() => query))
    const originalSetItem = Storage.prototype.setItem
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === THEME_STORAGE_KEY) {
        throw new Error('Storage unavailable')
      }
      originalSetItem.call(this, key, value)
    })

    try {
      const user = userEvent.setup()
      renderApp()
      const toggle = screen.getByRole('button', { name: 'Dark mode' })

      await user.click(toggle)
      await user.click(toggle)
      query.matches = true
      expect(onChange).toBeDefined()
      act(() => onChange?.())

      expect(toggle).toHaveAttribute('aria-pressed', 'false')
      expect(document.documentElement.dataset.theme).toBe('light')
    } finally {
      setItem.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('starts each page at the top so the sticky header does not cover its title', async () => {
    const user = userEvent.setup()
    renderApp()
    vi.mocked(window.scrollTo).mockClear()

    await user.click(screen.getByRole('link', { name: 'Claims' }))

    expect(screen.getByRole('heading', { level: 1, name: 'Claims' })).toBeInTheDocument()
    expect(window.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'instant' })
  })

  it('illustrates each type of insurance with its own decorative graphic', () => {
    renderApp()

    for (const productId of ['auto', 'home', 'life', 'travel']) {
      const icon = screen.getByTestId(`product-icon-${productId}`)
      const svg = icon.querySelector('svg')
      expect(svg).not.toBeNull()
      expect(svg).toHaveAttribute('aria-hidden', 'true')
      expect(svg!.children.length).toBeGreaterThan(0)
    }
  })

  it('blocks the quote journey until the applicant details are valid', async () => {
    const user = userEvent.setup()
    renderApp()

    await user.click(screen.getAllByRole('button', { name: /get a quote/i })[0])
    await user.click(screen.getByRole('button', { name: /quote home insurance/i }))
    await user.click(screen.getByRole('button', { name: /continue to cover/i }))

    const alert = screen.getByRole('alert')
    expect(within(alert).getByText(/enter the name of the person/i)).toBeInTheDocument()
    expect(within(alert).getByText(/enter a valid email address/i)).toBeInTheDocument()
    expect(alert).toHaveFocus()
  })

  it('moves focus to the main content from the skip link', async () => {
    const user = userEvent.setup()
    renderApp()

    await user.click(screen.getByRole('button', { name: /skip to main content/i }))

    expect(screen.getByRole('main')).toHaveFocus()
  })

  it('names the page in the document title', async () => {
    const user = userEvent.setup()
    renderApp()

    expect(document.title).toBe('Home — Advantage')

    await user.click(screen.getAllByRole('button', { name: /get a quote/i })[0])

    expect(document.title).toBe('Get a quote — Advantage')
  })

  it('lets you step back to a completed step of the quote wizard', async () => {
    const user = userEvent.setup()
    renderApp()

    await user.click(screen.getAllByRole('button', { name: /get a quote/i })[0])
    await user.click(screen.getByRole('button', { name: /quote home insurance/i }))

    await user.type(screen.getByLabelText(/full name/i), 'Alex Turner')
    await user.type(screen.getByLabelText(/email address/i), 'alex@example.com')
    await user.type(screen.getByLabelText(/date of birth/i), '1986-01-01')
    await user.type(screen.getByLabelText(/postcode/i), 'M1 2AB')
    await user.click(screen.getByRole('button', { name: /continue to cover/i }))

    expect(screen.getByRole('heading', { name: /choose your cover/i })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /your details.*completed/i }))

    expect(screen.getByRole('heading', { name: /about you/i })).toBeInTheDocument()
    expect(screen.getByLabelText(/full name/i)).toHaveValue('Alex Turner')
  })

  it('prevents stepping back after buying a policy', async () => {
    const user = userEvent.setup()
    renderApp()

    await buyMotorPolicy(user)

    expect(screen.queryByRole('button', { name: /completed, go back/i })).not.toBeInTheDocument()
  })

  it('quotes, buys and then claims on a policy', async () => {
    const user = userEvent.setup()
    renderApp()

    await buyMotorPolicy(user)
    expect(screen.getByText(/is now active/i)).toBeInTheDocument()

    await user.click(screen.getByRole('link', { name: /policies/i }))
    expect(screen.getByText(/ADV-AUTO-000001/)).toBeInTheDocument()

    await user.click(screen.getByRole('link', { name: /claims/i }))
    await user.selectOptions(screen.getByLabelText(/policy/i), 'ADV-AUTO-000001')
    await user.type(screen.getByLabelText(/date of the incident/i), today)
    await user.type(
      screen.getByLabelText(/what happened/i),
      'Rear ended at a set of traffic lights on the ring road.',
    )
    await user.type(screen.getByLabelText(/amount claimed/i), '2400')
    await user.click(screen.getByRole('button', { name: /submit claim/i }))

    expect(screen.getByText(/CLM-000001 submitted/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /mark as in review/i })).toBeInTheDocument()
  })

  it('rejects a claim that is older than the policy', async () => {
    const user = userEvent.setup()
    renderApp()

    await buyMotorPolicy(user)
    await user.click(screen.getByRole('link', { name: /claims/i }))

    await user.selectOptions(screen.getByLabelText(/policy/i), 'ADV-AUTO-000001')
    await user.type(screen.getByLabelText(/date of the incident/i), '2020-02-02')
    await user.type(
      screen.getByLabelText(/what happened/i),
      'Rear ended at a set of traffic lights on the ring road.',
    )
    await user.type(screen.getByLabelText(/amount claimed/i), '2400')
    await user.click(screen.getByRole('button', { name: /submit claim/i }))

    expect(screen.getByText(/before the policy started/i)).toBeInTheDocument()
  })

  it('sets the platform up from the admin portal', async () => {
    const user = userEvent.setup()
    renderApp()

    await user.click(screen.getByRole('link', { name: /admin/i }))
    expect(screen.getByRole('heading', { name: /admin portal/i })).toBeInTheDocument()

    const brandName = screen.getByLabelText(/platform name/i)
    await user.clear(brandName)
    await user.type(brandName, 'Northwind Cover')
    await user.click(screen.getByRole('checkbox', { name: /travel insurance/i }))
    await user.click(screen.getByRole('button', { name: /save settings/i }))

    expect(screen.getByRole('status')).toHaveTextContent(/settings saved/i)
    expect(screen.getByRole('banner')).toHaveTextContent('Northwind Cover')

    await user.click(screen.getByRole('link', { name: /home/i }))
    expect(screen.queryByRole('heading', { name: 'Travel insurance' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Motor insurance' })).toBeInTheDocument()
  })

  it('reports invalid platform settings', async () => {
    const user = userEvent.setup()
    renderApp()

    await user.click(screen.getByRole('link', { name: /admin/i }))
    await user.clear(screen.getByLabelText(/support email/i))
    await user.click(screen.getByRole('button', { name: /save settings/i }))

    expect(screen.getByRole('alert')).toHaveTextContent(/valid support email/i)
  })
})

describe('Returning customers', () => {
  it('fills in the details from the last quote, which can be cleared', async () => {
    const user = userEvent.setup()
    seed(buyPolicy('p1', daysAgo(10)), '/quote/home')
    renderApp()

    expect(screen.getByText(/filled in your details from your last quote/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/full name/i)).toHaveValue('Alex Turner')

    await user.click(screen.getByRole('button', { name: /clear my details/i }))

    expect(screen.getByLabelText(/full name/i)).toHaveValue('')
    expect(screen.getByLabelText(/full name/i)).toHaveFocus()
    expect(screen.queryByText(/filled in your details/i)).not.toBeInTheDocument()
  })

  it('describes the platform with its configured name and loyalty discount', () => {
    seed([
      {
        type: 'settings/updated',
        settings: { ...emptyState.settings, brandName: 'Northwind Cover', maxLoyaltyDiscount: 0.1 },
      },
    ])
    renderApp()

    expect(screen.getByRole('heading', { name: 'Why Northwind Cover' })).toBeInTheDocument()
    expect(screen.getByText('Up to 10% loyalty discount across your policies')).toBeInTheDocument()
  })
})

describe('Managing policies', () => {
  it('offers a new quote in place of an expired one, and lets you discard it', async () => {
    const user = userEvent.setup()
    seed([{ type: 'quote/created', id: 'q1', input: motorInput(), now: daysAgo(40) }], '/policies')
    renderApp()

    const quote = screen.getByRole('article')
    expect(within(quote).getByText('Expired')).toBeInTheDocument()
    expect(within(quote).queryByRole('button', { name: /buy this policy/i })).not.toBeInTheDocument()
    expect(within(quote).getByRole('button', { name: /get a new quote/i })).toBeInTheDocument()

    await user.click(within(quote).getByRole('button', { name: /discard quote/i }))

    expect(screen.getByText(/no saved quotes/i)).toBeInTheDocument()
  })

  it('finds a policy by policyholder, postcode or policy number', async () => {
    const user = userEvent.setup()
    seed(
      [
        ...buyPolicy('p1', daysAgo(10)),
        ...buyPolicy('p2', daysAgo(5), { fullName: 'Tom Reed', postcode: 'LS2 7EY' }),
      ],
      '/policies',
    )
    renderApp()

    const search = screen.getByRole('searchbox', { name: /search/i })
    await user.type(search, 'ls2')

    expect(screen.getByText(/showing 1 of 2 policies/i)).toBeInTheDocument()
    expect(screen.getByText('ADV-AUTO-000002')).toBeInTheDocument()
    expect(screen.queryByText('ADV-AUTO-000001')).not.toBeInTheDocument()

    await user.clear(search)
    await user.type(search, 'nobody')
    await user.click(screen.getByRole('button', { name: /show all policies/i }))

    expect(screen.getByText(/showing 2 of 2 policies/i)).toBeInTheDocument()
  })

  it('shows the new price before a policy is renewed', async () => {
    const user = userEvent.setup()
    const state = seed(
      [
        ...buyPolicy('p1', daysAgo(350)),
        { type: 'settings/updated', settings: { ...emptyState.settings, taxRate: 0.2 } },
      ],
      '/policies',
    )
    renderApp()

    await user.click(screen.getByRole('button', { name: 'Renew' }))

    expect(screen.getByRole('group', { name: /confirm renewal/i })).toHaveFocus()
    expect(screen.getByTestId('renewal-price')).toHaveTextContent(
      `up from ${formatCurrency(state.policies[0].premium.total)}`,
    )

    await user.click(screen.getByRole('button', { name: /confirm renewal/i }))

    expect(screen.getByRole('status')).toHaveTextContent(/renewed\. your cover now runs until/i)
  })

  it('shows the refund before a policy is cancelled', async () => {
    const user = userEvent.setup()
    seed(buyPolicy('p1', daysAgo(100)), '/policies')
    renderApp()

    const cancel = screen.getByRole('button', { name: /cancel policy/i })
    await user.click(cancel)
    const confirm = screen.getByRole('group', { name: /confirm cancellation/i })

    expect(confirm).toHaveFocus()
    expect(confirm).toHaveTextContent(/you will be refunded £[\d,]+\.\d{2} for the unused part/i)

    await user.click(within(confirm).getByRole('button', { name: /keep policy/i }))
    expect(cancel).toHaveFocus()

    await user.click(cancel)
    await user.click(screen.getByRole('button', { name: /yes, cancel/i }))

    expect(screen.getByRole('status')).toHaveTextContent(
      /policy cancelled\. a refund of £[\d,]+\.\d{2} will be paid to you/i,
    )
    expect(screen.queryByRole('button', { name: /cancel policy/i })).not.toBeInTheDocument()
  })

  it('keeps a cancelled policy in view until the search changes', async () => {
    const user = userEvent.setup()
    seed([...buyPolicy('p1', daysAgo(20)), ...buyPolicy('p2', daysAgo(10))], '/policies')
    renderApp()

    await user.selectOptions(screen.getByRole('combobox', { name: 'Status' }), 'active')
    const [card] = screen.getAllByRole('article')
    expect(card).toHaveTextContent('ADV-AUTO-000002')

    await user.click(within(card).getByRole('button', { name: /cancel policy/i }))
    await user.click(screen.getByRole('button', { name: /yes, cancel/i }))

    expect(screen.getByRole('status')).toHaveTextContent(/policy cancelled/i)
    expect(screen.getByRole('status')).toHaveFocus()
    expect(screen.getByText(/showing 2 of 2 policies/i)).toBeInTheDocument()

    await user.type(screen.getByRole('searchbox', { name: /search/i }), 'adv')

    expect(screen.getByText(/showing 1 of 2 policies/i)).toBeInTheDocument()
    expect(screen.queryByText('ADV-AUTO-000002')).not.toBeInTheDocument()
  })

  it('shows a printable policy schedule with the claims made', async () => {
    const user = userEvent.setup()
    const print = vi.spyOn(window, 'print').mockImplementation(() => {})
    seed([...buyPolicy('p1', daysAgo(10)), makeClaim('c1', 2400)], '/policies')
    renderApp()

    await user.click(screen.getByRole('button', { name: /policy schedule/i }))

    expect(screen.getByRole('heading', { level: 1, name: /policy schedule/i })).toBeInTheDocument()
    expect(document.title).toBe('Policy schedule ADV-AUTO-000001 — Advantage')
    expect(within(screen.getByRole('table')).getByText('CLM-000001')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /print or save as pdf/i }))

    expect(print).toHaveBeenCalledOnce()
    print.mockRestore()
  })
})

describe('Handling claims', () => {
  it('filters claims by status and adds handler notes to the timeline', async () => {
    const user = userEvent.setup()
    seed(
      [
        ...buyPolicy('p1', daysAgo(30)),
        makeClaim('c1', 400),
        makeClaim('c2', 600),
        {
          type: 'claim/advanced',
          claimId: 'c1',
          status: 'declined',
          note: 'Not covered by the policy.',
          now: new Date().toISOString(),
        },
      ],
      '/claims',
    )
    renderApp()

    await user.selectOptions(screen.getByLabelText(/filter by status/i), 'declined')

    expect(screen.getByText('CLM-000001')).toBeInTheDocument()
    expect(screen.queryByText('CLM-000002')).not.toBeInTheDocument()

    await user.selectOptions(screen.getByLabelText(/filter by status/i), 'open')
    await user.type(screen.getByLabelText(/handler note/i), 'Photos of the damage received.')
    await user.click(screen.getByRole('button', { name: /mark as in review/i }))

    const timeline = screen.getAllByRole('listitem').map((item) => item.textContent)
    expect(timeline).toContainEqual(expect.stringMatching(/^In review.*Photos of the damage received\.$/))
  })

  it('fills in the claim from the documents attached and keeps them with the claim', async () => {
    const user = userEvent.setup()
    seed(buyPolicy('p1', daysAgo(30)), '/claims')
    renderApp()
    const incident = daysAgo(2).slice(0, 10)
    const report = new File(
      [
        [
          'Policy number: ADV-AUTO-000001',
          `Date of incident: ${incident}`,
          'Description: Rear ended at a set of traffic lights on the ring road.',
          'Total: £2,400.00',
        ].join('\n'),
      ],
      'report.txt',
      { type: 'text/plain' },
    )
    const photo = new File([new Uint8Array(2048)], 'damage.png', { type: 'image/png' })

    await user.type(screen.getByLabelText(/amount claimed/i), '1800')
    await user.upload(screen.getByLabelText(/photos and documents/i), [report, photo])

    expect(await screen.findByRole('status')).toHaveTextContent(
      /we filled in the policy, date of the incident and what happened from report\.txt\./i,
    )
    expect(screen.getByLabelText(/policy/i)).toHaveValue('ADV-AUTO-000001')
    expect(screen.getByLabelText(/date of the incident/i)).toHaveValue(incident)
    expect(screen.getByLabelText(/what happened/i)).toHaveValue(
      'Rear ended at a set of traffic lights on the ring road.',
    )
    // What the customer typed is never replaced.
    expect(screen.getByLabelText(/amount claimed/i)).toHaveValue(1800)

    await user.click(screen.getByRole('button', { name: /remove damage\.png/i }))
    const attached = screen.getByRole('list', { name: /attached files/i })
    expect(within(attached).getAllByRole('listitem')).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: /submit claim/i }))

    expect(await screen.findByText(/CLM-000001 submitted/i)).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: /attached files/i })).not.toBeInTheDocument()
    const card = screen.getByRole('article')
    expect(card).toHaveTextContent(/Photos and documents/)
    expect(card).toHaveTextContent(/report\.txt/)
    expect(card).not.toHaveTextContent(/damage\.png/)
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as AppState
    const attachment = saved.claims[0].attachments![0]
    const kept = await readEvidence(attachment.id!, attachment.type, null)
    expect(await kept?.text()).toContain('Policy number: ADV-AUTO-000001')
  })

  it('refuses a file that is too large to attach', async () => {
    const user = userEvent.setup()
    seed(buyPolicy('p1', daysAgo(30)), '/claims')
    renderApp()
    const video = new File(['x'], 'video.jpg', { type: 'image/jpeg' })
    Object.defineProperty(video, 'size', { value: 11 * 1024 * 1024 })

    await user.upload(screen.getByLabelText(/photos and documents/i), video)

    expect(await screen.findByRole('alert')).toHaveTextContent(/video\.jpg is larger than 10 MB/i)
    expect(screen.queryByRole('list', { name: /attached files/i })).not.toBeInTheDocument()
  })

  it('preserves pending reads when more files are attached', async () => {
    const user = userEvent.setup()
    seed(buyPolicy('p1', daysAgo(30)), '/claims')
    renderApp()
    let finishFirst!: (text: string) => void
    let finishSecond!: (text: string) => void
    const first = new File([''], 'first.txt', { type: 'text/plain' })
    const second = new File([''], 'second.txt', { type: 'text/plain' })
    Object.defineProperty(first, 'text', { value: () => new Promise<string>((resolve) => { finishFirst = resolve }) })
    Object.defineProperty(second, 'text', { value: () => new Promise<string>((resolve) => { finishSecond = resolve }) })
    const picker = screen.getByLabelText(/photos and documents/i)

    await user.upload(picker, first)
    await user.upload(picker, second)
    await user.upload(picker, new File([''], 'photo.png', { type: 'image/png' }))
    await act(async () => {
      finishFirst('Description: First report')
      finishSecond('Description: Second report\nTotal: £250')
    })

    expect(screen.getByLabelText(/what happened/i)).toHaveValue('First report')
    expect(screen.getByLabelText(/amount claimed/i)).toHaveValue(250)
    expect(within(screen.getByRole('list', { name: /attached files/i })).getAllByRole('listitem')).toHaveLength(3)
  })

  it('ignores pending reads after an attachment is removed', async () => {
    const user = userEvent.setup()
    seed(buyPolicy('p1', daysAgo(30)), '/claims')
    renderApp()
    let finish!: (text: string) => void
    const file = new File([''], 'slow.txt', { type: 'text/plain' })
    Object.defineProperty(file, 'text', { value: () => new Promise<string>((resolve) => { finish = resolve }) })
    await user.upload(screen.getByLabelText(/photos and documents/i), file)
    await user.click(screen.getByRole('button', { name: /remove slow\.txt/i }))
    await act(async () => { finish('Description: Removed report') })

    expect(screen.getByLabelText(/what happened/i)).toHaveValue('')
  })
})

describe('Keeping data safe', () => {
  it('keeps an unquarantined original until clear data is confirmed', async () => {
    const user = userEvent.setup()
    localStorage.setItem(STORAGE_KEY, '{"private":')
    window.location.hash = '/admin'
    const originalSetItem = Storage.prototype.setItem
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === UNREADABLE_STORAGE_KEY) throw new DOMException('Full', 'QuotaExceededError')
      originalSetItem.call(this, key, value)
    })
    try {
      renderApp()
      expect(localStorage.getItem(STORAGE_KEY)).toBe('{"private":')
      expect(screen.getByText(/latest changes could not be saved/i)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Clear all data' }))
      await user.click(screen.getByRole('button', { name: 'Keep data' }))
      expect(localStorage.getItem(STORAGE_KEY)).toBe('{"private":')
      await user.click(screen.getByRole('button', { name: 'Clear all data' }))
      await user.click(screen.getByRole('button', { name: 'Yes, clear all data' }))
      expect(localStorage.getItem(STORAGE_KEY)).not.toContain('{"private":')
    } finally {
      setItem.mockRestore()
    }
  })

  it('removes the unreadable recovery copy only after confirming clear data', async () => {
    const user = userEvent.setup()
    const settings = { ...emptyState.settings, brandName: 'Northwind Cover' }
    seed([
      { type: 'settings/updated', settings },
      ...buyPolicy('p1', daysAgo(10)),
    ], '/admin')
    localStorage.setItem(UNREADABLE_STORAGE_KEY, '{"private":')
    localStorage.setItem('unrelated', 'keep')
    renderApp()

    await user.click(screen.getByRole('button', { name: 'Clear all data' }))
    await user.click(screen.getByRole('button', { name: 'Keep data' }))
    expect(localStorage.getItem(UNREADABLE_STORAGE_KEY)).toBe('{"private":')

    await user.click(screen.getByRole('button', { name: 'Clear all data' }))
    await user.click(screen.getByRole('button', { name: 'Yes, clear all data' }))

    expect(localStorage.getItem(UNREADABLE_STORAGE_KEY)).toBeNull()
    expect(localStorage.getItem('unrelated')).toBe('keep')
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toMatchObject({
      settings: { brandName: 'Northwind Cover' },
      quotes: [],
      policies: [],
      claims: [],
    })
  })

  it('warns when the unreadable recovery copy cannot be removed', async () => {
    const user = userEvent.setup()
    window.location.hash = '/admin'
    localStorage.setItem(UNREADABLE_STORAGE_KEY, '{"private":')
    renderApp()
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('Storage unavailable')
    })
    try {
      await user.click(screen.getByRole('button', { name: 'Clear all data' }))
      await user.click(screen.getByRole('button', { name: 'Yes, clear all data' }))

      expect(screen.getByRole('alert')).toHaveTextContent(/recovery copy could not be removed/i)
      expect(localStorage.getItem(UNREADABLE_STORAGE_KEY)).toBe('{"private":')
    } finally {
      removeItem.mockRestore()
    }
  })

  it('warns when changes cannot be saved and stops once they can', async () => {
    const user = userEvent.setup()
    seed([...buyPolicy('p1', daysAgo(30)), ...buyPolicy('p2', daysAgo(30))], '/policies')
    const originalSetItem = Storage.prototype.setItem
    let full = true
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (full && key === STORAGE_KEY) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      }
      originalSetItem.call(this, key, value)
    })
    async function openCancellation() {
      const cancel = screen.getAllByRole('button', { name: 'Cancel policy' })[0]
      const card = cancel.closest('article')!
      await user.click(cancel)
      return card
    }
    async function submitCancellation(card: HTMLElement) {
      const confirm = within(card).getByRole('group', { name: /confirm cancellation/i })
      const submit = within(confirm).getByRole('button', { name: /yes, cancel/i })
      await waitFor(() => expect(submit).toBeEnabled())
      await user.click(submit)
    }
    async function expectCancelled(card: HTMLElement) {
      expect(await within(card).findByRole('status')).toHaveTextContent(/policy cancelled/i)
    }

    try {
      renderApp()
      expect(screen.queryByText(/could not be saved/i)).not.toBeInTheDocument()

      const first = await openCancellation()
      await submitCancellation(first)
      expect(await within(first).findByRole('alert')).toHaveTextContent(/could not be saved/i)
      expect(within(first).queryByText(/policy cancelled/i)).not.toBeInTheDocument()
      expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).policies).toMatchObject([
        { status: 'active' },
        { status: 'active' },
      ])

      const warning = (await screen.findByText(/your latest changes could not be saved/i))
        .closest('[role="alert"]')
      expect(warning).toHaveTextContent(/download a backup/i)
      expect(within(warning as HTMLElement).getByRole('link', { name: /download a backup/i }))
        .toHaveAttribute('href', '#/admin')

      full = false
      await submitCancellation(first)
      await expectCancelled(first)
      const second = await openCancellation()
      await submitCancellation(second)
      await expectCancelled(second)

      await waitFor(() =>
        expect(screen.queryByText(/could not be saved/i)).not.toBeInTheDocument(),
      )
      expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}').policies).toMatchObject([
        { status: 'cancelled' },
        { status: 'cancelled' },
      ])
    } finally {
      setItem.mockRestore()
    }
  })

  it('shows changes made in another tab', () => {
    window.location.hash = '/policies'
    renderApp()
    expect(screen.getByText(/you do not have any policies yet/i)).toBeInTheDocument()

    saveState(buildState(buyPolicy('p1', daysAgo(1))), localStorage)
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))
    })

    expect(screen.getByText('ADV-AUTO-000001')).toBeInTheDocument()
  })

  it('refreshes the agreed cancellation balance after another tab changes claims', async () => {
    const user = userEvent.setup()
    const bought = buyPolicy('p1', daysAgo(20))
    seed(bought, '/policies')
    renderApp()

    await user.click(screen.getByRole('button', { name: /cancel policy/i }))
    const confirmation = screen.getByRole('group', { name: /confirm cancellation/i })
    const initialPreview = confirmation.textContent

    saveState(buildState([...bought, makeClaim('c1', 2400)]), localStorage)
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))
    })

    await user.click(within(confirmation).getByRole('button', { name: /yes, cancel/i }))

    expect(await screen.findByText(/cancellation balance changed/i)).toBeInTheDocument()
    expect(confirmation.textContent).not.toBe(initialPreview)
    expect(screen.getByRole('button', { name: /cancel policy/i })).toBeInTheDocument()
  })

  it('restores a backup after showing what it contains', async () => {
    const user = userEvent.setup()
    window.location.hash = '/admin'
    renderApp()
    const backup = createBackup(
      buildState(buyPolicy('p1', daysAgo(1))),
      new Date('2026-03-01T09:30:00.000Z'),
    )
    const input = screen.getByLabelText(/restore from a backup file/i)

    await user.upload(input, new File(['not a backup'], 'notes.json', { type: 'application/json' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/notes\.json cannot be restored/i)

    await user.upload(input, new File([backup], 'backup.json', { type: 'application/json' }))
    let confirm = await screen.findByRole('group', { name: /confirm restore/i })

    expect(confirm).toHaveTextContent(
      'backup.json, backed up on 01 Mar 2026, contains 1 quote, 1 policy and 0 claims.',
    )

    await user.click(within(confirm).getByRole('button', { name: /cancel/i }))

    expect(screen.queryByRole('group', { name: /confirm restore/i })).not.toBeInTheDocument()
    expect(input).toHaveFocus()

    await user.upload(input, new File([backup], 'backup.json', { type: 'application/json' }))
    confirm = await screen.findByRole('group', { name: /confirm restore/i })
    await user.click(within(confirm).getByRole('button', { name: /restore this backup/i }))

    expect(screen.getByRole('status')).toHaveTextContent(/backup restored/i)
    expect(screen.getByRole('status')).toHaveFocus()

    await user.click(screen.getByRole('link', { name: /policies/i }))

    expect(screen.getByText('ADV-AUTO-000001')).toBeInTheDocument()
  })

  it('keeps claim files and the current data when a backup cannot be saved', async () => {
    const user = userEvent.setup()
    const current = seed(buyPolicy('p1', daysAgo(1)), '/admin')
    const keepOnly = vi.fn(async () => undefined)
    render(
      <AppProvider>
        <EvidenceContext.Provider value={{ save: async () => undefined, read: async () => null, keepOnly }}>
          <App />
        </EvidenceContext.Provider>
      </AppProvider>,
    )
    const originalSetItem = Storage.prototype.setItem
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === STORAGE_KEY) throw new DOMException('Full', 'QuotaExceededError')
      originalSetItem.call(this, key, value)
    })
    try {
      const backupState = {
        ...emptyState,
        settings: { ...emptyState.settings, brandName: 'Restored Cover' },
      }
      const backup = createBackup(backupState, new Date('2026-03-01T09:30:00.000Z'))
      await user.upload(
        screen.getByLabelText(/restore from a backup file/i),
        new File([backup], 'backup.json', { type: 'application/json' }),
      )
      const confirm = await screen.findByRole('group', { name: /confirm restore/i })
      await user.click(within(confirm).getByRole('button', { name: /restore this backup/i }))

      expect(await screen.findByText(/backup could not be saved/i)).toBeInTheDocument()
      expect(screen.getByRole('group', { name: /confirm restore/i })).toBeInTheDocument()
      expect(keepOnly).not.toHaveBeenCalled()
      expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).policies).toHaveLength(current.policies.length)
    } finally {
      setItem.mockRestore()
    }
  })

  it('keeps claim files and data when clearing cannot be saved', async () => {
    const user = userEvent.setup()
    const current = seed(buyPolicy('p1', daysAgo(1)), '/admin')
    const keepOnly = vi.fn(async () => undefined)
    render(
      <AppProvider>
        <EvidenceContext.Provider value={{ save: async () => undefined, read: async () => null, keepOnly }}>
          <App />
        </EvidenceContext.Provider>
      </AppProvider>,
    )
    const originalSetItem = Storage.prototype.setItem
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === STORAGE_KEY) throw new DOMException('Full', 'QuotaExceededError')
      originalSetItem.call(this, key, value)
    })
    try {
      await user.click(screen.getByRole('button', { name: 'Clear all data' }))
      await user.click(screen.getByRole('button', { name: 'Yes, clear all data' }))

      expect(await screen.findByText(/could not be saved as cleared/i)).toBeInTheDocument()
      expect(keepOnly).not.toHaveBeenCalled()
      expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).policies).toHaveLength(current.policies.length)
    } finally {
      setItem.mockRestore()
    }
  })
})
