import { useState, type FormEvent } from 'react'
import { ConfirmPanel } from '../components/ConfirmPanel'
import { useAccount } from '../state/AccountContext'
import { isPasskeySupported } from '../state/vault'

/** Shown instead of every page while the account's data is encrypted. */
export function UnlockPage() {
  const { account, unlockWithPassword, unlockWithPasskey, deleteAccount } = useAccount()
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [startingAgain, setStartingAgain] = useState(false)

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

      <form className="card" onSubmit={submit} noValidate>
        {error && (
          <div className="alert alert--error" role="alert">
            {error}
          </div>
        )}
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
        <p className="field__help">
          There is no server, so the password cannot be reset. Without it or a passkey the data
          cannot be decrypted, but you can delete the account and start again.
        </p>
        {startingAgain ? (
          <ConfirmPanel
            label="Confirm starting again"
            actions={
              <>
                <button type="button" className="button button--danger" onClick={deleteAccount}>
                  Yes, delete the account and its data
                </button>
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => setStartingAgain(false)}
                >
                  Keep trying
                </button>
              </>
            }
          >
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
