import { useState, type FormEvent } from 'react'
import { ConfirmPanel } from '../components/ConfirmPanel'
import { navigate } from '../router'
import { useAccount } from '../state/AccountContext'
import { isPasskeySupported, MIN_PASSWORD_LENGTH, newPasswordProblems } from '../state/vault'

/** Shown instead of every page while the account's data is encrypted. */
export function UnlockPage() {
  const { account, unlockWithPassword, unlockWithPasskey, recoverAccount, deleteAccount } =
    useAccount()
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [startingAgain, setStartingAgain] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [recovering, setRecovering] = useState(false)
  const [recoveryKey, setRecoveryKey] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')

  if (!account) {
    return null
  }

  async function attempt(unlock: () => Promise<string | null>) {
    setBusy(true)
    setError(null)
    let problem: string | null
    try {
      problem = await unlock()
    } catch (caught) {
      problem = caught instanceof Error ? caught.message : 'Your data could not be unlocked.'
    }
    // On success this page is replaced, so only a failure needs the form back.
    if (problem) {
      setError(problem)
      setBusy(false)
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    void attempt(async () =>
      (await unlockWithPassword(password)) ? null : 'That password is not right. Try again.',
    )
  }

  function recover(event: FormEvent) {
    event.preventDefault()
    void attempt(async () => {
      const [problem] = newPasswordProblems(newPassword, confirmation)
      if (problem) {
        return problem
      }
      if (await recoverAccount(recoveryKey, newPassword)) {
        // The account page shows the recovery key that replaces the used one.
        navigate('/account')
        return null
      }
      return 'That recovery key is not right, or it has already been used or replaced.'
    })
  }

  async function tryDelete() {
    setDeleting(true)
    setDeleteError(null)
    try {
      await deleteAccount()
    } catch (caught) {
      setDeleteError(caught instanceof Error ? caught.message : 'The account could not be deleted. Try again.')
    } finally {
      setDeleting(false)
    }
  }

  const canUsePasskey = account.passkeys.length > 0 && isPasskeySupported()

  return (
    <section className="page account">
      <header className="page__header">
        <h1>Unlock your data</h1>
        <p>
          {account.name}, your quotes, policies and claims are encrypted. Enter your password or
          use a passkey to unlock them.
        </p>
      </header>

      {error && (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      )}
      <form className="card" onSubmit={submit} noValidate>
        <input type="text" hidden readOnly autoComplete="username" value={account.name} />
        <div className="field">
          <label htmlFor="unlockPassword">Password</label>
          <input
            id="unlockPassword"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>
        <div className="button-row">
          <button type="submit" className="button" disabled={busy}>
            {busy ? 'Unlocking…' : 'Unlock'}
          </button>
          {canUsePasskey && (
            <button
              type="button"
              className="button button--secondary"
              disabled={busy}
              onClick={() =>
                void attempt(async () => {
                  await unlockWithPasskey()
                  return null
                })
              }
            >
              Unlock with a passkey
            </button>
          )}
        </div>
      </form>

      <section className="card section">
        <h2>Forgotten your password?</h2>
        {account.recovery ? (
          <>
            <p className="field__help">
              Set a new password with the recovery key you were given when you created the account.
            </p>
            {recovering ? (
              <form onSubmit={recover} noValidate aria-label="Set a new password">
                <div className="field">
                  <label htmlFor="recoveryKey">Recovery key</label>
                  <input
                    id="recoveryKey"
                    type="text"
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    value={recoveryKey}
                    onChange={(event) => setRecoveryKey(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="recoveryPassword">New password</label>
                  <input
                    id="recoveryPassword"
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(event) => setNewPassword(event.target.value)}
                    aria-describedby="recoveryPasswordHelp"
                  />
                  <span className="field__help" id="recoveryPasswordHelp">
                    At least {MIN_PASSWORD_LENGTH} characters.
                  </span>
                </div>
                <div className="field">
                  <label htmlFor="recoveryPasswordConfirm">Confirm new password</label>
                  <input
                    id="recoveryPasswordConfirm"
                    type="password"
                    autoComplete="new-password"
                    value={confirmation}
                    onChange={(event) => setConfirmation(event.target.value)}
                  />
                </div>
                <button type="submit" className="button" disabled={busy}>
                  {busy ? 'Checking…' : 'Set the new password'}
                </button>
              </form>
            ) : (
              <button
                type="button"
                className="button button--secondary"
                onClick={() => setRecovering(true)}
              >
                Use my recovery key
              </button>
            )}
          </>
        ) : (
          <p className="field__help">
            This account has no recovery key, so a forgotten password cannot be reset.
          </p>
        )}
        <p className="field__help">
          Without the password, a recovery key or a passkey the data cannot be decrypted, but you
          can delete the account and start again.
        </p>
        {startingAgain ? (
          <ConfirmPanel
            label="Confirm starting again"
            actions={
              <>
                <button type="button" className="button button--danger" disabled={deleting} onClick={() => void tryDelete()}>
                  {deleting ? 'Deleting…' : 'Yes, delete the account and its data'}
                </button>
                <button
                  type="button"
                  className="button button--secondary"
                  disabled={deleting}
                  onClick={() => setStartingAgain(false)}
                >
                  Keep trying
                </button>
              </>
            }
          >
            {deleteError && <p className="alert alert--error" role="alert">{deleteError}</p>}
            <p>
              The encrypted quotes, policies, claims and settings are deleted. A backup file can
              be restored afterwards from the admin portal.
            </p>
          </ConfirmPanel>
        ) : (
          <button
            type="button"
            className="button button--danger"
            onClick={() => setStartingAgain(true)}
          >
            Delete the account and start again
          </button>
        )}
      </section>
    </section>
  )
}
