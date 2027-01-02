import { useEffect } from 'react'
import { useRoute } from './router'
import { AccountPage } from './pages/AccountPage'
import { AdminPage } from './pages/AdminPage'
import { AssistantPage } from './pages/AssistantPage'
import { ClaimsPage } from './pages/ClaimsPage'
import { ComparePage } from './pages/ComparePage'
import { HomePage } from './pages/HomePage'
import { NotificationsPage } from './pages/NotificationsPage'
import { PaymentsPage } from './pages/PaymentsPage'
import { PoliciesPage } from './pages/PoliciesPage'
import { PolicyChangePage } from './pages/PolicyChangePage'
import { PolicySchedulePage } from './pages/PolicySchedulePage'
import { ProofPage } from './pages/ProofPage'
import { QuotePage } from './pages/QuotePage'
import { UnlockPage } from './pages/UnlockPage'
import { useAccount } from './state/AccountContext'
import { useApp } from './state/AppContext'
import { useClaimDraft } from './state/claimDraft'
import { useRemote } from './state/RemoteContext'
import { activeNotifications } from './state/selectors'
import { useTheme } from './theme'

const navItems = [
  { path: '/', label: 'Home' },
  { path: '/quote', label: 'Get a quote' },
  { path: '/policies', label: 'Policies' },
  { path: '/claims', label: 'Claims' },
  { path: '/alerts', label: 'Alerts' },
  { path: '/assistant', label: 'Assistant' },
  { path: '/admin', label: 'Admin' },
  { path: '/account', label: 'Account' },
]

const pageTitles: Record<string, string> = {
  '': 'Home',
  quote: 'Get a quote',
  policies: 'Your policies',
  claims: 'Claims',
  payments: 'Payments',
  alerts: 'Alerts',
  compare: 'Compare quotes',
  assistant: 'Assistant',
  admin: 'Admin portal',
  account: 'Your account',
}

const policyPageTitles: Record<string, string> = {
  change: 'Change your cover',
  proof: 'Proof of insurance',
}

function isCurrent(navPath: string, segments: string[]): boolean {
  const section = segments[0] ? `/${segments[0]}` : '/'
  return navPath === section
}

export function App() {
  const { path, segments, query } = useRoute()
  const { state, saveFailed, refreshError, retryRefresh } = useApp()
  const { status, account } = useAccount()
  const { session, problem, dismissProblem } = useRemote()
  const { scope: claimScope } = useClaimDraft()
  const locked = status === 'locked' && !session
  const alertCount = activeNotifications(state, new Date()).length
  const { theme, toggleTheme } = useTheme()
  const section = segments[0] ?? ''

  const pageTitle = locked
    ? 'Unlock your data'
    : section === 'policies' && segments[1]
      ? `${policyPageTitles[segments[2]] ?? 'Policy schedule'} ${segments[1]}`
      : (pageTitles[section] ?? 'Page not found')

  useEffect(() => {
    document.title = `${pageTitle} — ${state.settings.brandName}`
  }, [pageTitle, state.settings.brandName])

  // Start every page at the top, otherwise following a link from further down a page leaves the
  // new page's title scrolled up underneath the sticky header.
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' })
    // On narrow screens the navigation scrolls sideways; bring the current section into view.
    document
      .querySelector('.nav__link[aria-current="page"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [path])

  let page
  switch (locked ? 'locked' : section) {
    case 'locked':
      page = <UnlockPage />
      break
    case '':
      page = <HomePage />
      break
    case 'quote':
      page = <QuotePage productId={segments[1]} />
      break
    case 'policies':
      if (!segments[1]) {
        page = <PoliciesPage />
      } else if (segments[2] === 'change') {
        page = <PolicyChangePage key={segments[1]} policyNumber={segments[1]} />
      } else if (segments[2] === 'proof') {
        page = <ProofPage policyNumber={segments[1]} />
      } else {
        page = <PolicySchedulePage policyNumber={segments[1]} />
      }
      break
    case 'claims':
      page = <ClaimsPage key={claimScope} />
      break
    case 'admin':
      page = session ? (
        <div className="page">
          <h1>Admin portal</h1>
          <p>
            The settings of an online account are managed by whoever runs the server, not from this
            page.
          </p>
        </div>
      ) : (
        <AdminPage />
      )
      break
    case 'payments':
      page = <PaymentsPage policyNumber={query.get('policy') ?? undefined} />
      break
    case 'alerts':
      page = <NotificationsPage />
      break
    case 'compare':
      page = <ComparePage />
      break
    case 'assistant':
      page = <AssistantPage key={claimScope} />
      break
    case 'account':
      page = <AccountPage />
      break
    default:
      page = (
        <div className="page">
          <h1>Page not found</h1>
          <p>
            The page you were looking for does not exist. <a href="#/">Return to the homepage</a>.
          </p>
        </div>
      )
  }

  return (
    <div className="app">
      <button
        type="button"
        className="skip-link"
        onClick={() => document.getElementById('main-content')?.focus()}
      >
        Skip to main content
      </button>
      <header className="site-header">
        <div className="site-header__inner">
          <a className="brand" href="#/">
            <span className="brand__mark" aria-hidden="true">
              A
            </span>
            <span>
              {state.settings.brandName}
              <span className="visually-hidden"> — your one stop insurance platform</span>
            </span>
          </a>
          {!locked && (
            <nav className="nav" aria-label="Main">
              {navItems.filter((item) => !session || item.path !== '/admin').map((item) => (
                <a
                  key={item.path}
                  className="nav__link"
                  href={`#${item.path}`}
                  aria-current={isCurrent(item.path, segments) ? 'page' : undefined}
                >
                  {item.label}
                  {item.path === '/policies' && state.policies.length > 0
                    ? ` (${state.policies.length})`
                    : ''}
                  {item.path === '/alerts' && alertCount > 0 ? ` (${alertCount})` : ''}
                </a>
              ))}
            </nav>
          )}
          <button
            type="button"
            className="theme-toggle"
            aria-pressed={theme === 'dark'}
            onClick={toggleTheme}
          >
            <svg
              key={theme}
              viewBox="0 0 24 24"
              width="20"
              height="20"
              aria-hidden="true"
              focusable="false"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              {theme === 'dark' ? (
                <>
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
                </>
              ) : (
                <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />
              )}
            </svg>
            <span className="visually-hidden">Dark mode</span>
          </button>
        </div>
      </header>

      <main id="main-content" tabIndex={-1}>
        {saveFailed && (
          <div className="alert alert--error save-warning" role="alert">
            <strong>Your latest changes could not be saved in this browser.</strong>
            <p>
              Storage may be full or switched off, so they will be lost when this page is closed.{' '}
              <a href="#/admin">Download a backup</a> to keep a copy.
            </p>
          </div>
        )}
        {account?.evidenceEncryptionPending && (
          <div className="alert alert--error save-warning" role="alert">
            <strong>Some claim files are still stored without encryption.</strong>
            <p>
              Lock and unlock this account to retry encryption. This warning stays until the files
              have been encrypted.
            </p>
          </div>
        )}
        {refreshError && (
          <div className="alert alert--error save-warning" role="alert">
            <strong>Online records need to be refreshed.</strong>
            <p>{refreshError}</p>
            <button
              type="button"
              className="button button--secondary button--small"
              onClick={() => void retryRefresh()}
            >
              Retry refresh
            </button>
          </div>
        )}
        {problem && (
          <div className="alert alert--error save-warning" role="alert">
            <strong>Your online account needs attention.</strong>
            <p>{problem}</p>
            <button
              type="button"
              className="button button--secondary button--small"
              onClick={dismissProblem}
            >
              Dismiss
            </button>
          </div>
        )}
        {page}
      </main>

      <footer className="site-footer">
        <div className="site-footer__inner">
          <span>
            {state.settings.brandName} Insurance — a demonstration platform. No real cover is
            provided.
          </span>
          <span>Need help? {state.settings.supportEmail}</span>
        </div>
      </footer>
    </div>
  )
}
