import { useState, type FormEvent } from 'react'
import { ConfirmPanel } from '../components/ConfirmPanel'
import { ErrorSummary } from '../components/ErrorSummary'
import { formatDate } from '../domain/format'
import { useAccount } from '../state/AccountContext'
import { useApp } from '../state/AppContext'
import { useRemote } from '../state/RemoteContext'
import { savedApplicant } from '../state/selectors'
import {
  isPasskeySupported,
  MIN_PASSWORD_LENGTH,
  newPasswordProblems,
  passwordProblems,
} from '../state/vault'
import { OnlineAccount, OnlineSignIn } from './OnlineAccount'

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.'
}

/** Create an account to encrypt the data, then manage passkeys, locking and deletion. */
export function AccountPage() {
  const { status } = useAccount()
  const { session } = useRemote()
  const [created, setCreated] = useState(false)

  if (session) {
    return (
      <section className="page account">
        <header className="page__header">
          <h1>Your account</h1>
        </header>
        <OnlineAccount />
      </section>
    )
  }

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
      <OnlineSignIn />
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
        account is kept in this browser only, so nobody can reset a forgotten password for you. You
        get a recovery key to set a new one. If you lose the password, the recovery key and every
        passkey, the data cannot be recovered, so keep a backup.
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

/** Shows a recovery key that was just issued, until the customer says it has been kept. */
function NewRecoveryKey() {
  const { newRecoveryKey, acknowledgeRecoveryKey } = useAccount()
  if (!newRecoveryKey) {
    return null
  }
  return (
    <section className="card section" aria-labelledby="newRecoveryKey">
      <h2 id="newRecoveryKey">Keep your recovery key</h2>
      <p>
        <code className="recovery-key">{newRecoveryKey}</code>
      </p>
      <p>
        Write this key down or keep it in a password manager, away from this device. It sets a new
        password if you forget yours, it works once, and it is not shown again.
      </p>
      <button type="button" className="button" onClick={acknowledgeRecoveryKey}>
        I have kept my recovery key
      </button>
    </section>
  )
}

function ChangePassword() {
  const { account, changePassword } = useAccount()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [errors, setErrors] = useState<string[]>([])
  const [changed, setChanged] = useState(false)
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setChanged(false)
    const problems = newPasswordProblems(next, confirmation)
    setErrors(problems)
    if (problems.length > 0) {
      return
    }
    setBusy(true)
    try {
      if (await changePassword(current, next)) {
        setChanged(true)
        setCurrent('')
        setNext('')
        setConfirmation('')
      } else {
        setErrors(['The current password is not right.'])
      }
    } catch (error) {
      setErrors([message(error)])
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="card section" onSubmit={(event) => void submit(event)} noValidate>
      <h2>Change password</h2>
      <p className="field__help">
        The old password stops working straight away. Passkeys and the recovery key keep working,
        and other open tabs are locked.
      </p>
      <ErrorSummary title="The password could not be changed" errors={errors} />
      {changed && (
        <div className="alert alert--success" role="status">
          Password changed. Use the new one the next time you unlock your data.
        </div>
      )}
      <input type="text" hidden readOnly autoComplete="username" value={account?.name ?? ''} />
      <div className="field">
        <label htmlFor="currentPassword">Current password</label>
        <input
          id="currentPassword"
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(event) => setCurrent(event.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor="newPassword">New password</label>
        <input
          id="newPassword"
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(event) => setNext(event.target.value)}
          aria-describedby="newPasswordHelp"
        />
        <span className="field__help" id="newPasswordHelp">
          At least {MIN_PASSWORD_LENGTH} characters.
        </span>
      </div>
      <div className="field">
        <label htmlFor="newPasswordConfirm">Confirm new password</label>
        <input
          id="newPasswordConfirm"
          type="password"
          autoComplete="new-password"
          value={confirmation}
          onChange={(event) => setConfirmation(event.target.value)}
        />
      </div>
      <button type="submit" className="button" disabled={busy}>
        {busy ? 'Changing password…' : 'Change password'}
      </button>
    </form>
  )
}

function RecoveryKey() {
  const { account, renewRecoveryKey } = useAccount()
  const [error, setError] = useState<string | null>(null)
  const recovery = account?.recovery

  async function renew() {
    setError(null)
    try {
      await renewRecoveryKey()
    } catch (caught) {
      setError(message(caught))
    }
  }

  return (
    <section className="card section">
      <h2>Recovery key</h2>
      <p className="field__help">
        {recovery
          ? `A recovery key was issued on ${formatDate(recovery.createdAt)}. If you have lost it, make a new one. The old one then stops working.`
          : 'This account has no recovery key. Make one so that you can set a new password if you forget yours.'}
      </p>
      {error && (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      )}
      <button type="button" className="button button--secondary" onClick={() => void renew()}>
        {recovery ? 'Replace the recovery key' : 'Make a recovery key'}
      </button>
    </section>
  )
}

function AccountDetails({ created }: { created: boolean }) {
  const {
    account,
    addPasskey,
    removePasskey,
    lock,
    discardAndLock,
    deleteAccount,
    newRecoveryKey,
  } = useAccount()
  const [passkeyError, setPasskeyError] = useState<string | null>(null)
  const [passkeyNotice, setPasskeyNotice] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [locking, setLocking] = useState(false)
  const [lockFailed, setLockFailed] = useState(false)
  const [lockProblem, setLockProblem] = useState<string | null>(null)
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
    setLockProblem(null)
    setLockFailed(false)
    try {
      setLockFailed(!(await lock()))
    } catch (error) {
      setLockProblem(message(error))
    } finally {
      setLocking(false)
    }
  }

  function discardChangesAndLock() {
    try {
      discardAndLock()
    } catch (error) {
      setLockFailed(false)
      setLockProblem(message(error))
    }
  }

  async function tryDelete() {
    setDeleting(true)
    setDeleteError(null)
    try {
      await deleteAccount()
    } catch (error) {
      setDeleteError(message(error))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      {created && (
        <div className="alert alert--success" role="status">
          Account created. Your records are now encrypted in this browser.
        </div>
      )}
      <NewRecoveryKey />

      <section className="card section">
        <h2>{account.name}</h2>
        <p className="field__help">
          Account created on {formatDate(account.createdAt)}. Your quotes, policies, claims and
          settings are encrypted with AES-256-GCM before they are saved. Claim photos and documents
          are stored separately and may still need encryption. The account stays unlocked in this
          tab until you lock it or close the page.
        </p>
        <button type="button" className="button button--secondary" onClick={() => void tryLock()} disabled={locking}>
          {locking ? 'Saving before locking…' : 'Lock now'}
        </button>
        {lockProblem && <div className="alert alert--error" role="alert">{lockProblem}</div>}
        {lockFailed && (
          <ConfirmPanel
            label="Unsaved changes"
            actions={
              <>
                <button type="button" className="button button--danger" onClick={discardChangesAndLock}>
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

      <ChangePassword />
      {!newRecoveryKey && <RecoveryKey />}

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
                <button type="button" className="button button--danger" disabled={deleting} onClick={() => void tryDelete()}>
                  {deleting ? 'Deleting…' : 'Yes, delete my account and data'}
                </button>
                <button
                  type="button"
                  className="button button--secondary"
                  disabled={deleting}
                  onClick={() => setConfirmingDelete(false)}
                >
                  Keep my account
                </button>
              </>
            }
          >
            {deleteError && <p className="alert alert--error" role="alert">{deleteError}</p>}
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
