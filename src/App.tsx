import { useEffect } from 'react'
import { useRoute } from './router'
import { AccountPage } from './pages/AccountPage'
import { AdminPage } from './pages/AdminPage'
import { ClaimsPage } from './pages/ClaimsPage'
import { HomePage } from './pages/HomePage'
import { PoliciesPage } from './pages/PoliciesPage'
import { PolicySchedulePage } from './pages/PolicySchedulePage'
import { QuotePage } from './pages/QuotePage'
import { UnlockPage } from './pages/UnlockPage'
import { useAccount } from './state/AccountContext'
import { useApp } from './state/AppContext'
import { useTheme } from './theme'

const navItems = [
  { path: '/', label: 'Home' },
  { path: '/quote', label: 'Get a quote' },
  { path: '/policies', label: 'Policies' },
  { path: '/claims', label: 'Claims' },
  { path: '/admin', label: 'Admin' },
  { path: '/account', label: 'Account' },
]

const pageTitles: Record<string, string> = {
  '': 'Home',
  quote: 'Get a quote',
  policies: 'Your policies',
  claims: 'Claims',
  admin: 'Admin portal',
  account: 'Your account',
}

function isCurrent(navPath: string, segments: string[]): boolean {
  const section = segments[0] ? `/${segments[0]}` : '/'
  return navPath === section
}

export function App() {
  const { path, segments } = useRoute()
  const { state, saveFailed } = useApp()
  const { status } = useAccount()
  const locked = status === 'locked'
  const { theme, toggleTheme } = useTheme()
  const section = segments[0] ?? ''

  const pageTitle = locked
    ? 'Unlock your data'
    : section === 'policies' && segments[1]
      ? `Policy schedule ${segments[1]}`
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
      page = segments[1] ? <PolicySchedulePage policyNumber={segments[1]} /> : <PoliciesPage />
      break
    case 'claims':
      page = <ClaimsPage />
      break
    case 'admin':
      page = <AdminPage />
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
              <span className="brand__tag"> — your one stop insurance platform</span>
            </span>
          </a>
          {!locked && (
            <nav className="nav" aria-label="Main">
              {navItems.map((item) => (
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
