import { useState, type FormEvent } from 'react'
import { ErrorSummary } from '../components/ErrorSummary'
import { useRemote } from '../state/RemoteContext'
import { defaultServerUrl, serverUrlProblem } from '../state/remote'
import { MIN_PASSWORD_LENGTH } from '../state/vault'

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.'
}

/** Signs in to an API server, which then holds the records instead of this browser. */
export function OnlineSignIn() {
  const { signIn, register } = useRemote()
  const [mode, setMode] = useState<'closed' | 'sign-in' | 'register'>('closed')
  const [url, setUrl] = useState(defaultServerUrl)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [errors, setErrors] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const registering = mode === 'register'

  async function submit(event: FormEvent) {
    event.preventDefault()
    const problems = [serverUrlProblem(url)].flatMap((problem) => (problem ? [problem] : []))
    if (registering && !name.trim()) {
      problems.push('Enter your name.')
    }
    if (!email.trim() || !password) {
      problems.push('Enter your email and password.')
    } else if (registering && password.length < MIN_PASSWORD_LENGTH) {
      problems.push(`Use a password of at least ${MIN_PASSWORD_LENGTH} characters.`)
    }
    setErrors(problems)
    if (problems.length > 0) {
      return
    }
    setBusy(true)
    try {
      await (registering
        ? register(url, { name, email, password })
        : signIn(url, email, password))
    } catch (error) {
      setErrors([message(error)])
      setBusy(false)
    }
  }

  return (
    <section className="card section">
      <h2>Use a server instead</h2>
      <p className="field__help">
        If your insurer runs an Advantage server, sign in to see your records on any device. The
        records in this browser stay here, are not sent to the server, and come back when you sign
        out.
      </p>
      {mode === 'closed' ? (
        <div className="button-row">
          <button type="button" className="button button--secondary" onClick={() => setMode('sign-in')}>
            Sign in online
          </button>
          <button type="button" className="button button--ghost" onClick={() => setMode('register')}>
            Register online
          </button>
        </div>
      ) : (
        <form onSubmit={(event) => void submit(event)} noValidate>
          <ErrorSummary
            title={registering ? 'You could not be registered' : 'You could not be signed in'}
            errors={errors}
          />
          <div className="field">
            <label htmlFor="onlineServer">Server address</label>
            <input
              id="onlineServer"
              type="url"
              placeholder="https://"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
            />
          </div>
          {registering && (
            <div className="field">
              <label htmlFor="onlineName">Name</label>
              <input
                id="onlineName"
                type="text"
                autoComplete="name"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
          )}
          <div className="field">
            <label htmlFor="onlineEmail">Online email</label>
            <input
              id="onlineEmail"
              type="email"
              autoComplete="username"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="onlinePassword">Online password</label>
            <input
              id="onlinePassword"
              type="password"
              autoComplete={registering ? 'new-password' : 'current-password'}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            {registering && (
              <span className="field__help">At least {MIN_PASSWORD_LENGTH} characters.</span>
            )}
          </div>
          <div className="button-row">
            <button type="submit" className="button" disabled={busy}>
              {busy ? 'Please wait…' : registering ? 'Create online account' : 'Sign in'}
            </button>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => {
                setErrors([])
                setMode(registering ? 'sign-in' : 'register')
              }}
            >
              {registering ? 'I already have an online account' : 'I need an online account'}
            </button>
          </div>
        </form>
      )}
    </section>
  )
}

/** The account page while signed in to a server. */
export function OnlineAccount() {
  const { session, signOut, changePassword, reauthenticate } = useRemote()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [errors, setErrors] = useState<string[]>([])
  const [changed, setChanged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [reauthPassword, setReauthPassword] = useState('')
  const [reauthError, setReauthError] = useState<string[]>([])
  const [reauthBusy, setReauthBusy] = useState(false)
  const [reauthDone, setReauthDone] = useState(false)
  if (!session) {
    return null
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setChanged(false)
    if (next.length < MIN_PASSWORD_LENGTH) {
      setErrors([`Use a new password of at least ${MIN_PASSWORD_LENGTH} characters.`])
      return
    }
    setErrors([])
    setBusy(true)
    try {
      await changePassword(current, next)
      setChanged(true)
      setCurrent('')
      setNext('')
    } catch (error) {
      setErrors([message(error)])
    } finally {
      setBusy(false)
    }
  }

  async function renewSession(event: FormEvent) {
    event.preventDefault()
    setReauthError([])
    setReauthDone(false)
    if (!reauthPassword) {
      setReauthError(['Enter your online password.'])
      return
    }
    setReauthBusy(true)
    try {
      await reauthenticate(reauthPassword)
      setReauthDone(true)
    } catch (error) {
      setReauthError([message(error)])
    } finally {
      setReauthPassword('')
      setReauthBusy(false)
    }
  }

  return (
    <>
      <section className="card section">
        <h2>{session.name}</h2>
        <p>
          Signed in as {session.email} at {session.url}. Your records are kept on that server. This
          tab stays signed in until you sign out, close it, or 12 hours have passed.
        </p>
        <button type="button" className="button button--secondary" onClick={() => void signOut()}>
          Sign out
        </button>
      </section>
      <form className="card section" onSubmit={(event) => void renewSession(event)} noValidate>
        <h2>Sign in again</h2>
        <p className="field__help">
          If your session has ended while files need attention, sign in again to this account,
          then return to Claims to retry them.
        </p>
        <ErrorSummary title="You could not be signed in again" errors={reauthError} />
        {reauthDone && <div className="alert alert--success" role="status">Signed in again. Return to Claims to retry any pending files.</div>}
        <input type="text" hidden readOnly autoComplete="username" value={session.email} />
        <div className="field">
          <label htmlFor="onlineReauthPassword">Online password to sign in again</label>
          <input
            id="onlineReauthPassword"
            type="password"
            autoComplete="current-password"
            value={reauthPassword}
            onChange={(event) => setReauthPassword(event.target.value)}
          />
        </div>
        <button type="submit" className="button button--secondary" disabled={reauthBusy}>
          {reauthBusy ? 'Signing in…' : 'Sign in again'}
        </button>
      </form>
      <form className="card section" onSubmit={(event) => void submit(event)} noValidate>
        <h2>Change online password</h2>
        <p className="field__help">Every other device is signed out.</p>
        <ErrorSummary title="The password could not be changed" errors={errors} />
        {changed && (
          <div className="alert alert--success" role="status">
            Password changed.
          </div>
        )}
        <input type="text" hidden readOnly autoComplete="username" value={session.email} />
        <div className="field">
          <label htmlFor="onlineCurrentPassword">Current online password</label>
          <input
            id="onlineCurrentPassword"
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="onlineNewPassword">New online password</label>
          <input
            id="onlineNewPassword"
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(event) => setNext(event.target.value)}
          />
          <span className="field__help">At least {MIN_PASSWORD_LENGTH} characters.</span>
        </div>
        <button type="submit" className="button" disabled={busy}>
          {busy ? 'Changing password…' : 'Change online password'}
        </button>
      </form>
    </>
  )
}
