import { useState, type FormEvent } from 'react'
import { ConfirmPanel } from '../components/ConfirmPanel'
import { ErrorSummary } from '../components/ErrorSummary'
import { formatDate } from '../domain/format'
import { useAccount } from '../state/AccountContext'
import { useApp } from '../state/AppContext'
import { savedApplicant } from '../state/selectors'
import { isPasskeySupported, MIN_PASSWORD_LENGTH, passwordProblems } from '../state/vault'

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.'
}

/** Create an account to encrypt the data, then manage passkeys, locking and deletion. */
export function AccountPage() {
  const { status } = useAccount()
  const [created, setCreated] = useState(false)

  return (
    <section className="page account">
      <header className="page__header">
        <h1>Your account</h1>
        <p>
          An account encrypts your quotes, policies, claims and settings in this browser, so they
          can only be read after you unlock them with your password or a passkey.
        </p>
      </header>
      {status === 'unlocked' ? (
        <AccountDetails created={created} />
      ) : (
        <CreateAccount onCreated={() => setCreated(true)} />
      )}
    </section>
  )
}

function CreateAccount({ onCreated }: { onCreated: () => void }) {
  const { state } = useApp()
  const { createAccount } = useAccount()
  const [name, setName] = useState(() => savedApplicant(state)?.fullName ?? '')
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [errors, setErrors] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    const problems = passwordProblems(name, password, confirmation)
    setErrors(problems)
    if (problems.length > 0) {
      return
    }
    setBusy(true)
    try {
      await createAccount(name, password)
      onCreated()
    } catch (error) {
      setErrors([message(error)])
      setBusy(false)
    }
  }

  return (
    <form className="card" onSubmit={(event) => void submit(event)} noValidate>
      <h2>Create an account</h2>
      <p className="field__help">
        Your data is stored in this browser without encryption until you create an account. The
        account is kept in this browser only: there is no server, so nobody can reset a forgotten
        password. If you forget it and have no passkey, the data cannot be recovered, so keep a
        backup.
      </p>
      <ErrorSummary title="The account could not be created" errors={errors} />
      <div className="field">
        <label htmlFor="accountName">Your name</label>
        <input
          id="accountName"
          type="text"
          autoComplete="username"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor="accountPassword">Password</label>
        <input
          id="accountPassword"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          aria-describedby="accountPasswordHelp"
        />
        <span className="field__help" id="accountPasswordHelp">
          At least {MIN_PASSWORD_LENGTH} characters. A few unrelated words are easy to remember and
          hard to guess.
        </span>
      </div>
      <div className="field">
        <label htmlFor="accountPasswordConfirm">Confirm password</label>
        <input
          id="accountPasswordConfirm"
          type="password"
          autoComplete="new-password"
          value={confirmation}
          onChange={(event) => setConfirmation(event.target.value)}
        />
      </div>
      <button type="submit" className="button" disabled={busy}>
        {busy ? 'Encrypting your data…' : 'Create account and encrypt my data'}
      </button>
    </form>
  )
}

function AccountDetails({ created }: { created: boolean }) {
  const { account, addPasskey, removePasskey, lock, discardAndLock, deleteAccount } = useAccount()
  const [passkeyError, setPasskeyError] = useState<string | null>(null)
  const [passkeyNotice, setPasskeyNotice] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [locking, setLocking] = useState(false)
  const [lockFailed, setLockFailed] = useState(false)
  const supported = isPasskeySupported()

  if (!account) {
    return null
  }

  async function add() {
    setAdding(true)
    setPasskeyError(null)
    setPasskeyNotice(null)
    try {
      await addPasskey()
      setPasskeyNotice('Passkey added. You can now unlock your data with it.')
    } catch (error) {
      setPasskeyError(message(error))
    } finally {
      setAdding(false)
    }
  }

  function remove(id: string, label: string) {
    setPasskeyError(null)
    try {
      removePasskey(id)
      setPasskeyNotice(`${label} removed. It can no longer unlock your data.`)
    } catch (error) {
      setPasskeyError(message(error))
    }
  }

  async function tryLock() {
    setLocking(true)
    setLockFailed(!(await lock()))
    setLocking(false)
  }

  return (
    <>
      {created && (
        <div className="alert alert--success" role="status">
          Account created. Your data is now encrypted in this browser.
        </div>
      )}

      <section className="card">
        <h2>{account.name}</h2>
        <p className="field__help">
          Account created on {formatDate(account.createdAt)}. Everything is encrypted with
          AES-256-GCM before it is saved. It stays unlocked in this tab until you lock it or close
          the page.
        </p>
        <button type="button" className="button button--secondary" onClick={() => void tryLock()} disabled={locking}>
          {locking ? 'Saving before locking…' : 'Lock now'}
        </button>
        {lockFailed && (
          <ConfirmPanel
            label="Unsaved changes"
            actions={
              <>
                <button type="button" className="button button--danger" onClick={discardAndLock}>
                  Discard unsaved changes and lock
                </button>
                <button type="button" className="button button--secondary" onClick={() => setLockFailed(false)}>
                  Keep data unlocked
                </button>
              </>
            }
          >
            <p>
              Your changes could not be saved. <a href="#/admin">Download a backup</a> before
              locking, or discard the unsaved changes.
            </p>
          </ConfirmPanel>
        )}
      </section>

      <section className="card section">
        <h2>Passkeys</h2>
        <p className="field__help">
          A passkey unlocks your data with your fingerprint, face, device PIN or security key
          instead of the password. It needs a passkey provider that supports the WebAuthn PRF
          extension. Your password keeps working too.
        </p>
        {passkeyError && (
          <div className="alert alert--error" role="alert">
            {passkeyError}
          </div>
        )}
        {passkeyNotice && (
          <div className="alert alert--success" role="status">
            {passkeyNotice}
          </div>
        )}
        {account.passkeys.length > 0 ? (
          <ul className="passkey-list">
            {account.passkeys.map((passkey) => (
              <li key={passkey.id}>
                <span>
                  <strong>{passkey.label}</strong>{' '}
                  <span className="field__help">added {formatDate(passkey.createdAt)}</span>
                </span>
                <button
                  type="button"
                  className="button button--ghost button--small"
                  onClick={() => remove(passkey.id, passkey.label)}
                >
                  Remove {passkey.label}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p>No passkeys yet.</p>
        )}
        {supported ? (
          <button type="button" className="button" onClick={() => void add()} disabled={adding}>
            {adding ? 'Waiting for your passkey…' : 'Add a passkey'}
          </button>
        ) : (
          <p className="field__help">This browser does not support passkeys.</p>
        )}
      </section>

      <section className="card section">
        <h2>Delete account</h2>
        <p className="field__help">
          Deleting the account removes it and every quote, policy, claim and setting encrypted with
          it from this browser.
        </p>
        {confirmingDelete ? (
          <ConfirmPanel
            label="Confirm account deletion"
            actions={
              <>
                <button type="button" className="button button--danger" onClick={deleteAccount}>
                  Yes, delete my account and data
                </button>
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => setConfirmingDelete(false)}
                >
                  Keep my account
                </button>
              </>
            }
          >
            <p>
              This cannot be undone. Download a backup from the admin portal first if you may need
              the data again.
            </p>
          </ConfirmPanel>
        ) : (
          <button
            type="button"
            className="button button--danger"
            onClick={() => setConfirmingDelete(true)}
          >
            Delete account
          </button>
        )}
      </section>
    </>
  )
}
