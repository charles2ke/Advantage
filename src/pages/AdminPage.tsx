import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { ConfirmPanel } from '../components/ConfirmPanel'
import { products } from '../domain/catalog'
import { downloadBlob } from '../download'
import { formatCount, formatCurrency, formatDate } from '../domain/format'
import {
  defaultSettings,
  validateSettings,
  type IntegrationSetting,
  type PlatformSettings,
} from '../domain/settings'
import { getMarket, markets, type MarketId } from '../domain/markets'
import { integrationCatalog, type IntegrationId } from '../integrations/catalog'
import type { Claim, ProductId } from '../domain/types'
import { useApp } from '../state/AppContext'
import { backupFileName, createBackup, readBackup, type BackupSummary } from '../state/backup'
import { useEvidence } from '../state/EvidenceContext'
import { usePendingEvidence } from '../state/pendingEvidence'
import { browserStorage, discardUnreadable, emptyState, type AppState } from '../state/storage'

/** Browsers keep about 5 MB for each site, so a larger file could never be restored. */
const MAX_BACKUP_BYTES = 5 * 1024 * 1024

type RestoreStep =
  | { step: 'invalid'; fileName: string; error: string }
  | { step: 'confirm'; fileName: string; state: AppState; summary: BackupSummary }
  | { step: 'restored' }

function backupContents(summary: BackupSummary): string {
  const backedUp = Number.isNaN(new Date(summary.exportedAt).getTime())
    ? ''
    : `, backed up on ${formatDate(summary.exportedAt)},`
  return `${backedUp} contains ${formatCount(summary.quotes, 'quote')}, ${formatCount(
    summary.policies,
    'policy',
    'policies',
  )} and ${formatCount(summary.claims, 'claim')}.`
}

function toPercent(rate: number): string {
  return (Math.round(rate * 10000) / 100).toString()
}

function fromPercent(value: string): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed / 100 : Number.NaN
}

export function AdminPage() {
  const { state, dispatch, replaceAndSave } = useApp()
  const { keepOnly } = useEvidence()
  const { pending, beginDataReplacement } = usePendingEvidence()
  const [filesLeft, setFilesLeft] = useState(false)
  const [draft, setDraft] = useState<PlatformSettings>(state.settings)
  const [errors, setErrors] = useState<string[]>([])
  const [saved, setSaved] = useState(false)
  const [confirmingReset, setConfirmingReset] = useState(false)
  const [recoveryClearFailed, setRecoveryClearFailed] = useState(false)
  const [stateSaveFailed, setStateSaveFailed] = useState(false)
  const [savingState, setSavingState] = useState(false)
  const [checking, setChecking] = useState<IntegrationId | null>(null)
  const [checks, setChecks] = useState<Record<string, { ok: boolean; message: string }>>({})
  const [restore, setRestore] = useState<RestoreStep | null>(null)
  const backupFileInput = useRef<HTMLInputElement>(null)
  const restoredNotice = useRef<HTMLDivElement>(null)
  const restoreStep = restore?.step

  useEffect(() => {
    if (restoreStep === 'restored') {
      restoredNotice.current?.focus()
    }
  }, [restoreStep])

  function update(patch: Partial<PlatformSettings>) {
    setDraft((current) => ({ ...current, ...patch }))
    setSaved(false)
  }

  function toggleProduct(productId: ProductId) {
    update({
      enabledProducts: draft.enabledProducts.includes(productId)
        ? draft.enabledProducts.filter((id) => id !== productId)
        : [...draft.enabledProducts, productId],
    })
  }

  function updateIntegration(id: IntegrationId, patch: Partial<IntegrationSetting>) {
    update({
      integrations: {
        ...draft.integrations,
        [id]: { ...draft.integrations[id], ...patch },
      },
    })
    setChecks((current) => {
      const { [id]: _removed, ...rest } = current
      return rest
    })
  }

  async function testIntegration(id: IntegrationId) {
    const integration = integrationCatalog.find((candidate) => candidate.id === id)
    if (!integration) {
      return
    }
    setChecking(id)
    const result = await integration.check({ baseUrl: draft.integrations[id].baseUrl })
    setChecks((current) => ({
      ...current,
      [id]: result.ok
        ? { ok: true, message: result.data }
        : { ok: false, message: result.error },
    }))
    setChecking(null)
  }

  function save() {
    const settings = {
      ...draft,
      brandName: draft.brandName.trim(),
      supportEmail: draft.supportEmail.trim(),
      taxLabel: draft.taxLabel.trim(),
    }
    const found = validateSettings(settings)
    setErrors(found)
    if (found.length > 0) {
      setSaved(false)
      return
    }
    dispatch({ type: 'settings/updated', settings })
    setSaved(true)
    clearRestoredNotice()
  }

  function restoreDefaults() {
    setDraft(defaultSettings)
    setErrors([])
    dispatch({ type: 'settings/reset' })
    setSaved(true)
    clearRestoredNotice()
  }

  function clearRestoredNotice() {
    setRestore((current) => (current?.step === 'restored' ? null : current))
  }

  /** Deletes the stored claim files that no claim refers to any more. */
  async function dropFiles(claims: Claim[]) {
    setFilesLeft(false)
    try {
      await keepOnly(
        claims.flatMap((claim) => (claim.attachments ?? []).flatMap(({ id }) => (id ? [id] : []))),
      )
    } catch {
      setFilesLeft(true)
    }
  }

  async function clearData() {
    const release = beginDataReplacement()
    if (!release) return
    setSavingState(true)
    setStateSaveFailed(false)
    try {
      const cleared = { ...emptyState, settings: state.settings }
      if (!(await replaceAndSave(cleared, { discardUnreadable: true }))) {
        setStateSaveFailed(true)
        return
      }
      try {
        const storage = browserStorage()
        if (!storage) throw new Error('Storage unavailable')
        discardUnreadable(storage)
        setRecoveryClearFailed(false)
      } catch {
        setRecoveryClearFailed(true)
      }
      setConfirmingReset(false)
      setRestore(null)
      await dropFiles([])
    } finally {
      release()
      setSavingState(false)
    }
  }

  function downloadBackup() {
    const now = new Date()
    downloadBlob(
      new Blob([createBackup(state, now)], { type: 'application/json' }),
      backupFileName(state.settings.brandName, now),
    )
  }

  async function chooseBackup(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (!file) {
      setRestore(null)
      return
    }
    // Clearing the input lets the same file be chosen again after cancelling.
    input.value = ''
    if (file.size > MAX_BACKUP_BYTES) {
      setRestore({
        step: 'invalid',
        fileName: file.name,
        error: 'This file is too large to be a backup of this platform.',
      })
      return
    }
    let text: string
    try {
      text = await file.text()
    } catch {
      setRestore({ step: 'invalid', fileName: file.name, error: 'This file could not be opened.' })
      return
    }
    const result = readBackup(text)
    setRestore(
      result.ok
        ? { step: 'confirm', fileName: file.name, state: result.state, summary: result.summary }
        : { step: 'invalid', fileName: file.name, error: result.error },
    )
  }

  async function restoreBackup(restored: AppState) {
    const release = beginDataReplacement()
    if (!release) return
    setSavingState(true)
    setStateSaveFailed(false)
    try {
      if (!(await replaceAndSave(restored))) {
        setStateSaveFailed(true)
        return
      }
      setDraft(restored.settings)
      setErrors([])
      setSaved(false)
      setChecks({})
      setConfirmingReset(false)
      setRestore({ step: 'restored' })
      await dropFiles(restored.claims)
    } finally {
      release()
      setSavingState(false)
    }
  }

  function cancelRestore() {
    setRestore(null)
    backupFileInput.current?.focus()
  }

  const annualPremium = state.policies.reduce((total, policy) => total + policy.premium.total, 0)

  return (
    <section className="page">
      <header className="page__header" role="group" aria-labelledby="admin-page-title">
        <h1 id="admin-page-title">Admin portal</h1>
        <p>
          Set the platform up: name it, choose the products you sell and tune the pricing rules that
          every quote is rated with.
        </p>
      </header>

      <section className="section">
        <h2>Platform at a glance</h2>
        <div className="grid grid--stats">
          <div className="stat">
            <div className="stat__value">{draft.enabledProducts.length}</div>
            <div className="stat__label">Products on sale</div>
          </div>
          <div className="stat">
            <div className="stat__value">{state.quotes.length}</div>
            <div className="stat__label">Quotes issued</div>
          </div>
          <div className="stat">
            <div className="stat__value">{state.policies.length}</div>
            <div className="stat__label">Policies</div>
          </div>
          <div className="stat">
            <div className="stat__value">{formatCurrency(annualPremium)}</div>
            <div className="stat__label">Premium written</div>
          </div>
        </div>
      </section>

      {errors.length > 0 && (
        <div className="alert alert--error" role="alert">
          <strong>These settings could not be saved</strong>
          <ul>
            {errors.map((error) => (
              <li key={error}>{error}</li>
            ))}
          </ul>
        </div>
      )}

      {saved && (
        <div className="alert alert--success" role="status">
          Settings saved. New quotes use them straight away.
        </div>
      )}

      <div className="grid grid--two">
        <section className="card">
          <h2>Branding</h2>
          <div className="field">
            <label htmlFor="brandName">Platform name</label>
            <input
              id="brandName"
              type="text"
              value={draft.brandName}
              onChange={(event) => update({ brandName: event.target.value })}
            />
            <span className="field__help">Shown in the header and the footer.</span>
          </div>
          <div className="field">
            <label htmlFor="supportEmail">Support email</label>
            <input
              id="supportEmail"
              type="email"
              value={draft.supportEmail}
              onChange={(event) => update({ supportEmail: event.target.value })}
            />
            <span className="field__help">Where customers are told to go for help.</span>
          </div>
          <div className="field">
            <label htmlFor="market">Market</label>
            <select
              id="market"
              value={draft.market}
              onChange={(event) => {
                const market = getMarket(event.target.value as MarketId)
                update({ market: market.id, taxLabel: market.taxLabel, taxRate: market.taxRate })
              }}
            >
              {markets.map((market) => (
                <option key={market.id} value={market.id}>
                  {market.name}
                </option>
              ))}
            </select>
            <span className="field__help">
              Sets how postcodes are checked and how dates and numbers are written, and suggests a
              tax name and rate for you to check. Prices stay in pounds.
            </span>
          </div>
        </section>

        <section className="card">
          <h2>Products on sale</h2>
          <p className="field__help">
            Only the products selected here can be quoted and bought. Existing policies are not
            affected.
          </p>
          {products.map((product) => (
            <label className="checkbox-option" key={product.id}>
              <input
                type="checkbox"
                checked={draft.enabledProducts.includes(product.id)}
                onChange={() => toggleProduct(product.id)}
              />
              <span className="checkbox-option__text">
                <strong>{product.name}</strong>
                <span className="field__help">{product.tagline}</span>
              </span>
            </label>
          ))}
        </section>
      </div>

      <section className="section">
        <h2>Pricing rules</h2>
        <div className="grid grid--two">
          <div className="card">
            <div className="field">
              <label htmlFor="taxLabel">Name of the tax</label>
              <input
                id="taxLabel"
                type="text"
                value={draft.taxLabel}
                onChange={(event) => update({ taxLabel: event.target.value })}
              />
            </div>
            <div className="field">
              <label htmlFor="taxRate">{draft.taxLabel.trim() || 'Tax'} (%)</label>
              <input
                id="taxRate"
                type="number"
                min={0}
                max={50}
                step={0.5}
                value={toPercent(draft.taxRate)}
                onChange={(event) => update({ taxRate: fromPercent(event.target.value) })}
              />
            </div>
            <div className="field">
              <label htmlFor="monthlyLoading">Monthly instalment loading (%)</label>
              <input
                id="monthlyLoading"
                type="number"
                min={0}
                max={50}
                step={0.5}
                value={toPercent(draft.monthlyLoading)}
                onChange={(event) => update({ monthlyLoading: fromPercent(event.target.value) })}
              />
            </div>
          </div>
          <div className="card">
            <div className="field">
              <label htmlFor="loyaltyDiscountPerPolicy">Loyalty discount per policy (%)</label>
              <input
                id="loyaltyDiscountPerPolicy"
                type="number"
                min={0}
                max={50}
                step={0.5}
                value={toPercent(draft.loyaltyDiscountPerPolicy)}
                onChange={(event) =>
                  update({ loyaltyDiscountPerPolicy: fromPercent(event.target.value) })
                }
              />
            </div>
            <div className="field">
              <label htmlFor="maxLoyaltyDiscount">Maximum loyalty discount (%)</label>
              <input
                id="maxLoyaltyDiscount"
                type="number"
                min={0}
                max={50}
                step={0.5}
                value={toPercent(draft.maxLoyaltyDiscount)}
                onChange={(event) =>
                  update({ maxLoyaltyDiscount: fromPercent(event.target.value) })
                }
              />
            </div>
            <div className="field">
              <label htmlFor="quoteValidityDays">Quote validity (days)</label>
              <input
                id="quoteValidityDays"
                type="number"
                min={1}
                max={365}
                step={1}
                value={draft.quoteValidityDays}
                onChange={(event) =>
                  update({ quoteValidityDays: Number(event.target.value) })
                }
              />
            </div>
          </div>
        </div>
        <div className="button-row">
          <button type="button" className="button" onClick={save}>
            Save settings
          </button>
          <button type="button" className="button button--secondary" onClick={restoreDefaults}>
            Restore defaults
          </button>
          <span className="field__help">Restoring the defaults saves them straight away.</span>
        </div>
      </section>

      <section className="section">
        <h2>Integrations</h2>
        <p className="field__help">
          Advantage calls these public services live from the browser. Turn one off to run the
          platform without it, or point it at your own endpoint or proxy.
        </p>
        <div className="grid grid--two">
          {integrationCatalog.map((integration) => {
            const config = draft.integrations[integration.id]
            const check = checks[integration.id]
            return (
              <section className="card" key={integration.id}>
                <h3>{integration.name}</h3>
                <p className="field__help">{integration.description}</p>
                <p className="field__help">
                  Data from {integration.provider} —{' '}
                  <a href={integration.docsUrl} target="_blank" rel="noreferrer noopener">
                    API documentation
                  </a>
                </p>
                <label className="checkbox-option">
                  <input
                    type="checkbox"
                    checked={config.enabled}
                    onChange={() => updateIntegration(integration.id, { enabled: !config.enabled })}
                  />
                  <span className="checkbox-option__text">
                    <strong>Enabled</strong>
                  </span>
                </label>
                <div className="field">
                  <label htmlFor={`integration-${integration.id}`}>Endpoint</label>
                  <input
                    id={`integration-${integration.id}`}
                    type="url"
                    value={config.baseUrl}
                    onChange={(event) =>
                      updateIntegration(integration.id, { baseUrl: event.target.value })
                    }
                  />
                  <span className="field__help">
                    Default: {integration.defaultBaseUrl}
                  </span>
                </div>
                <div className="button-row">
                  <button
                    type="button"
                    className="button button--secondary"
                    disabled={checking === integration.id}
                    onClick={() => {
                      void testIntegration(integration.id)
                    }}
                  >
                    {checking === integration.id ? 'Testing…' : 'Test connection'}
                  </button>
                </div>
                {check && (
                  <p
                    className="field__help"
                    role="status"
                    data-testid={`check-${integration.id}`}
                  >
                    {check.ok ? 'Connected. ' : 'Not connected. '}
                    {check.message}
                  </p>
                )}
              </section>
            )
          })}
        </div>
        <div className="button-row">
          <button type="button" className="button" onClick={save}>
            Save integrations
          </button>
        </div>
      </section>

      <section className="section">
        <h2>Data</h2>
        {pending.length > 0 && (
          <div className="alert alert--error" role="alert">
            Photos or documents are still being saved or need attention. Return to Claims to retry
            or discard them before restoring a backup or clearing data.
          </div>
        )}
        <div className="grid grid--two">
          <section className="card">
            <h3>Back up and restore</h3>
            <p className="field__help">
              Everything is stored in this browser only. Download a backup to keep a copy of the
              quotes, policies, claims and settings, or restore one to move the platform to another
              browser. The photos and documents added to claims are not in the file, only their
              details. Backup files are not encrypted, so keep them somewhere safe.
            </p>
            <div className="button-row">
              <button type="button" className="button" onClick={downloadBackup}>
                Download a backup
              </button>
            </div>
            <div className="field backup-file">
              <label htmlFor="backupFile">Restore from a backup file</label>
              <input
                id="backupFile"
                ref={backupFileInput}
                type="file"
                accept=".json,application/json"
                onChange={(event) => {
                  void chooseBackup(event)
                }}
              />
              <span className="field__help">
                You can check what the file contains before anything is replaced.
              </span>
            </div>
            {restore?.step === 'invalid' && (
              <div className="alert alert--error" role="alert">
                <strong>{restore.fileName} cannot be restored</strong>
                <p>{restore.error}</p>
              </div>
            )}
            {restore?.step === 'confirm' && (
              <ConfirmPanel
                label="Confirm restore"
                actions={
                  <>
                    <button
                      type="button"
                      className="button button--danger"
                      disabled={savingState || pending.length > 0}
                      onClick={() => void restoreBackup(restore.state)}
                    >
                      {savingState ? 'Saving backup…' : 'Restore this backup'}
                    </button>
                    <button
                      type="button"
                      className="button button--secondary"
                      disabled={savingState}
                      onClick={cancelRestore}
                    >
                      Cancel
                    </button>
                  </>
                }
              >
                {stateSaveFailed && (
                  <p className="alert alert--error" role="alert">
                    The backup could not be saved. Existing records and claim files have not been
                    changed. Free up browser storage and try again.
                  </p>
                )}
                <p data-testid="backup-summary">
                  <strong>{restore.fileName}</strong>
                  {backupContents(restore.summary)}
                </p>
                {restore.summary.skipped > 0 && (
                  <p className="field__help">
                    {formatCount(restore.summary.skipped, 'record')} in the file{' '}
                    {restore.summary.skipped === 1 ? 'is' : 'are'} not valid and will be left out.
                  </p>
                )}
                <p className="field__help">
                  Restoring replaces all of the quotes, policies, claims and settings in this
                  browser. Stored claim photos and documents not referenced by the backup will be
                  deleted. The backup does not contain the files themselves.
                </p>
              </ConfirmPanel>
            )}
            {restore?.step === 'restored' && (
              <div
                className="alert alert--success"
                role="status"
                tabIndex={-1}
                ref={restoredNotice}
              >
                Backup restored. The platform now shows the data and settings from the file.
              </div>
            )}
          </section>
          <section className="card">
            <h3>Clear data</h3>
            <p className="field__help">
              Clearing the data removes every quote, policy, claim and claim file stored in this
              browser. The platform settings above are kept.
            </p>
            {filesLeft && (
              <div className="alert alert--error" role="alert">
                Files from earlier claims could not be removed. Clear this site's browser storage to
                remove them.
              </div>
            )}
            {recoveryClearFailed && (
              <div className="alert alert--error" role="alert">
                The unreadable recovery copy could not be removed. Clear this site's browser storage
                to remove it.
              </div>
            )}
            {stateSaveFailed && (
              <div className="alert alert--error" role="alert">
                The data could not be saved as cleared. Records and claim files have not been
                changed. Free up browser storage and try again.
              </div>
            )}
            <div className="button-row">
              {confirmingReset ? (
                <>
                  <span className="field__help">
                    This cannot be undone. Unreadable recovery data is also discarded. Download a
                    backup first if you may need the data again.
                  </span>
                  <button
                    type="button"
                    className="button button--danger"
                    disabled={savingState || pending.length > 0}
                    onClick={() => void clearData()}
                  >
                    {savingState ? 'Saving…' : 'Yes, clear all data'}
                  </button>
                  <button
                    type="button"
                    className="button button--secondary"
                    disabled={savingState}
                    onClick={() => setConfirmingReset(false)}
                  >
                    Keep data
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="button button--danger"
                  onClick={() => setConfirmingReset(true)}
                >
                  Clear all data
                </button>
              )}
            </div>
          </section>
        </div>
      </section>
    </section>
  )
}
