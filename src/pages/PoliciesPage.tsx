import { useEffect, useRef, useState } from 'react'
import { ConfirmPanel } from '../components/ConfirmPanel'
import { CoverageGaps } from '../components/CoverageGaps'
import { PremiumSummary } from '../components/PremiumSummary'
import { ProductIcon } from '../components/ProductIcon'
import { StatusBadge } from '../components/StatusBadge'
import { getProduct } from '../domain/catalog'
import { claimsInPeriod } from '../domain/claims'
import { formatCount, formatCurrency, formatDate, formatWholeCurrency } from '../domain/format'
import { outstandingInstalments, paymentFrequencyLabels } from '../domain/payments'
import { periodAt, policyPeriods, termsOn } from '../domain/periods'
import {
  cancellationBalance,
  countPoliciesInForce,
  filterPolicies,
  isRenewable,
  POLICY_TERM_MONTHS,
  policyStatusLabels,
  policyStatusOn,
  previewRenewal,
  RENEWAL_WINDOW_DAYS,
  renewalPreviewsMatch,
  type PolicyFilterStatus,
} from '../domain/policies'
import { quoteStatus, type QuoteStatus } from '../domain/rating'
import type { PaymentFrequency, Policy, PolicyStatus, Quote } from '../domain/types'
import { navigate } from '../router'
import { newId, useApp } from '../state/AppContext'
import { savedQuotes } from '../state/selectors'
import { useRemote } from '../state/RemoteContext'
import {
  previewPolicyCancellation,
  previewPolicyRenewal,
  type CancellationPreview,
} from '../state/remote'
import type { RenewalPreview } from '../domain/policies'

const policyStatuses = Object.keys(policyStatusLabels) as PolicyStatus[]

const quoteBadges: Record<QuoteStatus, { label: string; className: string }> = {
  open: { label: 'Quote', className: 'badge' },
  expired: { label: 'Expired', className: 'badge badge--expired' },
  unavailable: { label: 'Not on sale', className: 'badge badge--unavailable' },
}

export function PoliciesPage() {
  const { state, dispatch, dispatchAndWait } = useApp()
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<PolicyFilterStatus>('all')
  // Policies renewed or cancelled here stay listed until the search changes, so the
  // outcome can still be read when the policy no longer matches the status filter.
  const [changedPolicyIds, setChangedPolicyIds] = useState<string[]>([])
  const now = new Date()
  const quotes = savedQuotes(state)
  const matchingPolicies = filterPolicies(state.policies, { query, status: statusFilter }, now)
  const visiblePolicies = state.policies.filter(
    (policy) => matchingPolicies.includes(policy) || changedPolicyIds.includes(policy.id),
  )
  const validityDays = state.settings.quoteValidityDays

  function keepInView(policyId: string) {
    setChangedPolicyIds((ids) => (ids.includes(policyId) ? ids : [...ids, policyId]))
  }

  return (
    <div className="page">
      <header className="page__header">
        <h1>Your policies</h1>
        <p>Review your cover, renew it when it is due and keep your quotes in one place.</p>
      </header>

      <section className="section">
        <div className="section__title">
          <h2>Policies</h2>
          <button type="button" className="button button--ghost" onClick={() => navigate('/quote')}>
            Add another policy
          </button>
        </div>
        {state.policies.length === 0 ? (
          <div className="card empty-state">
            <p>You do not have any policies yet.</p>
            <button type="button" className="button" onClick={() => navigate('/quote')}>
              Get your first quote
            </button>
          </div>
        ) : (
          <>
            {state.policies.length > 1 && (
              <div className="toolbar" role="search" aria-label="Find a policy">
                <div className="field field--inline">
                  <label htmlFor="policySearch">Search</label>
                  <input
                    id="policySearch"
                    type="search"
                    placeholder="Policy number, name or postcode"
                    value={query}
                    onChange={(event) => {
                      setQuery(event.target.value)
                      setChangedPolicyIds([])
                    }}
                  />
                </div>
                <div className="field field--inline">
                  <label htmlFor="policyStatusFilter">Status</label>
                  <select
                    id="policyStatusFilter"
                    value={statusFilter}
                    onChange={(event) => {
                      setStatusFilter(event.target.value as PolicyFilterStatus)
                      setChangedPolicyIds([])
                    }}
                  >
                    <option value="all">All statuses</option>
                    {policyStatuses.map((status) => (
                      <option key={status} value={status}>
                        {policyStatusLabels[status]}
                      </option>
                    ))}
                  </select>
                </div>
                <p className="field__help toolbar__count" aria-live="polite">
                  Showing {visiblePolicies.length} of{' '}
                  {formatCount(state.policies.length, 'policy', 'policies')}
                </p>
              </div>
            )}
            {visiblePolicies.length === 0 ? (
              <div className="card empty-state">
                <p>No policies match your search.</p>
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => {
                    setQuery('')
                    setStatusFilter('all')
                  }}
                >
                  Show all policies
                </button>
              </div>
            ) : (
              <div className="grid">
                {visiblePolicies.map((policy) => (
                  <PolicyCard
                    key={policy.id}
                    policy={policy}
                    onRenew={async (agreedPremium) => {
                      keepInView(policy.id)
                      await dispatchAndWait({
                        type: 'policy/renewed',
                        policyId: policy.id,
                        now: new Date().toISOString(),
                        agreedPremium,
                      })
                    }}
                    onCancel={async (agreedBalance) => {
                      keepInView(policy.id)
                      await dispatchAndWait({
                        type: 'policy/cancelled',
                        policyId: policy.id,
                        now: new Date().toISOString(),
                        agreedBalance,
                      })
                    }}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </section>

      <section className="section">
        <div className="section__title">
          <h2>Saved quotes</h2>
          {quotes.length > 1 && (
            <button type="button" className="button button--ghost" onClick={() => navigate('/compare')}>
              Compare quotes
            </button>
          )}
        </div>
        {quotes.length === 0 ? (
          <div className="card empty-state">
            <p>
              No saved quotes. Any quote you generate is kept here and can be bought for{' '}
              {formatCount(validityDays, 'day')}.
            </p>
          </div>
        ) : (
          <div className="grid">
            {quotes.map((quote) => (
              <QuoteCard
                key={quote.id}
                quote={quote}
                status={quoteStatus(quote, state.settings, now)}
                onAccept={(frequency) =>
                  dispatch({
                    type: 'quote/accepted',
                    id: newId(),
                    quoteId: quote.id,
                    frequency,
                    now: new Date().toISOString(),
                  })
                }
                onDiscard={() => dispatch({ type: 'quote/discarded', quoteId: quote.id })}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

type Confirmation = 'renew' | 'cancel'

function PolicyCard({
  policy,
  onRenew,
  onCancel,
}: {
  policy: Policy
  onRenew: (agreedPremium: RenewalPreview) => Promise<void>
  onCancel: (agreedBalance: number) => Promise<void>
}) {
  const { state } = useApp()
  const { session } = useRemote()
  const [expanded, setExpanded] = useState(false)
  const [confirming, setConfirming] = useState<Confirmation | null>(null)
  const [notice, setNotice] = useState<Confirmation | null>(null)
  const [renewalPreview, setRenewalPreview] = useState<RenewalPreview | null>(null)
  const [cancellationPreview, setCancellationPreview] = useState<CancellationPreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const previewRequest = useRef(0)
  const renewButton = useRef<HTMLButtonElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const noticeRef = useRef<HTMLParagraphElement>(null)
  const product = getProduct(policy.productId)
  const now = new Date()
  const status = policyStatusOn(policy, now)
  const renewable = isRenewable(policy, now)
  const owed = outstandingInstalments(policy, now).reduce((sum, { amount }) => sum + amount, 0)
  const periods = policyPeriods(policy)
  const currentPeriod = periodAt(policy, now)
  const periodIndex = currentPeriod
    ? periods.findIndex(
        (period) =>
          period.startDate === currentPeriod.startDate && period.endDate === currentPeriod.endDate,
      )
    : -1
  const currentTerms = currentPeriod ? termsOn(currentPeriod, now) : policy
  const displayedPeriod = currentPeriod ?? policy
  const gapCover = currentPeriod
    ? {
        ...policy,
        ...currentTerms,
        previousPeriods: periods.slice(0, periodIndex),
      }
    : policy
  const coverages = product.coverages.filter((coverage) =>
    currentTerms.coverageIds.includes(coverage.id),
  )
  const confirmation =
    (confirming === 'renew' && renewable) || (confirming === 'cancel' && status !== 'cancelled')
      ? confirming
      : null

  useEffect(() => {
    noticeRef.current?.focus()
  }, [notice])

  function closeConfirmation() {
    previewRequest.current += 1
    setPreviewLoading(false)
    const trigger = confirming === 'renew' ? renewButton : cancelButton
    setConfirming(null)
    trigger.current?.focus()
  }

  async function getRenewalPreview(): Promise<RenewalPreview> {
    const previewNow = new Date()
    return session
      ? previewPolicyRenewal(session, policy.policyNumber)
      : {
          ...previewRenewal(policy, {
            on: previewNow,
            settings: state.settings,
            existingPolicies: countPoliciesInForce(state.policies, previewNow, policy.id),
          }),
        }
  }

  async function getCancellationPreview(): Promise<CancellationPreview> {
    const previewNow = new Date()
    if (session) {
      return previewPolicyCancellation(session, policy.policyNumber)
    }
    const balance = cancellationBalance(policy, previewNow, state.claims)
    return {
      balance,
      refund: Math.max(0, -balance),
      claimMade: periods.some(
        (period) =>
          new Date(period.endDate) > previewNow &&
          claimsInPeriod(policy, period, state.claims).length > 0,
      ),
      previewedAt: previewNow.toISOString(),
    }
  }

  async function beginConfirmation(next: Confirmation) {
    const request = ++previewRequest.current
    setNotice(null)
    setConfirming(next)
    setPreviewError(null)
    setPreviewLoading(true)
    setRenewalPreview(null)
    setCancellationPreview(null)
    try {
      if (next === 'renew') {
        const preview = await getRenewalPreview()
        if (request !== previewRequest.current) return
        setRenewalPreview(preview)
      } else {
        const preview = await getCancellationPreview()
        if (request !== previewRequest.current) return
        setCancellationPreview(preview)
      }
    } catch (error) {
      if (request === previewRequest.current) {
        setPreviewError(
          error instanceof Error
            ? error.message
            : 'The server could not preview this policy change.',
        )
      }
    } finally {
      if (request === previewRequest.current) {
        setPreviewLoading(false)
      }
    }
  }

  async function confirmRenewal() {
    const agreed = renewalPreview
    if (!agreed || previewLoading) {
      return
    }
    const request = ++previewRequest.current
    setPreviewLoading(true)
    setPreviewError(null)
    try {
      const latest = await getRenewalPreview()
      if (request !== previewRequest.current) return
      if (!renewalPreviewsMatch(agreed, latest)) {
        setRenewalPreview(latest)
        setPreviewError('The renewal details changed. Review the updated preview before confirming.')
        return
      }
      await onRenew(agreed)
      if (request === previewRequest.current) {
        setConfirming(null)
        setNotice('renew')
      }
    } catch (error) {
      if (request === previewRequest.current) {
        setPreviewError(
          error instanceof Error ? error.message : 'The renewal could not be confirmed.',
        )
      }
    } finally {
      if (request === previewRequest.current) {
        setPreviewLoading(false)
      }
    }
  }

  async function confirmCancellation() {
    const agreed = cancellationPreview
    if (!agreed || previewLoading) {
      return
    }
    const request = ++previewRequest.current
    setPreviewLoading(true)
    setPreviewError(null)
    try {
      const latest = await getCancellationPreview()
      if (request !== previewRequest.current) return
      if (
        latest.balance !== agreed.balance ||
        latest.refund !== agreed.refund ||
        latest.claimMade !== agreed.claimMade
      ) {
        setCancellationPreview(latest)
        setPreviewError(
          'The cancellation balance changed. Review the updated preview before confirming.',
        )
        return
      }
      await onCancel(agreed.balance)
      if (request === previewRequest.current) {
        setConfirming(null)
        setNotice('cancel')
      }
    } catch (error) {
      if (request === previewRequest.current) {
        setPreviewError(
          error instanceof Error ? error.message : 'The cancellation could not be confirmed.',
        )
      }
    } finally {
      if (request === previewRequest.current) {
        setPreviewLoading(false)
      }
    }
  }

  return (
    <article className="card record">
      <div className="record__head">
        <ProductIcon productId={product.id} size={36} />
        <div className="record__title">
          <h3>{product.name}</h3>
          <span className="record__reference">{policy.policyNumber}</span>
        </div>
        <StatusBadge status={status} />
      </div>

      <div className="record__meta">
        <div>
          {product.sumInsured.label}
          <strong>{formatWholeCurrency(currentTerms.sumInsured)}</strong>
        </div>
        <div>
          Excess
          <strong>{formatWholeCurrency(currentTerms.excess)}</strong>
        </div>
        <div>
          Annual premium
          <strong>{formatCurrency(currentTerms.premium.total)}</strong>
        </div>
        <div>
          Cover period
          <strong>
            {formatDate(displayedPeriod.startDate)} – {formatDate(displayedPeriod.endDate)}
          </strong>
        </div>
        {policy.cancelledAt && (
          <div>
            Cancelled on
            <strong>{formatDate(policy.cancelledAt)}</strong>
          </div>
        )}
        {policy.refund !== undefined && (
          <div>
            Refund
            <strong>{formatCurrency(policy.refund)}</strong>
          </div>
        )}
      </div>

      {notice === 'renew' && status === 'active' && (
        <p className="alert alert--success" role="status" tabIndex={-1} ref={noticeRef}>
          Renewed. Your cover now runs until {formatDate(policy.endDate)}.
        </p>
      )}
      {notice === 'cancel' && status === 'cancelled' && (
        <p className="alert alert--success" role="status" tabIndex={-1} ref={noticeRef}>
          Policy cancelled.{' '}
          {policy.refund
            ? `A refund of ${formatCurrency(policy.refund)} will be paid to you.`
            : owed > 0
              ? `You still owe ${formatCurrency(owed)} for the cover you have used.`
              : 'No refund is due.'}
        </p>
      )}
      {status !== 'cancelled' && owed > 0 && (
        <p className="alert alert--error">
          {formatCurrency(owed)} is due on this policy.{' '}
          <a href={`#/payments?policy=${policy.policyNumber}`}>See the payments</a>
        </p>
      )}
      {status === 'active' && expanded && <CoverageGaps cover={gapCover} />}

      {expanded && (
        <div className="grid grid--two">
          <div>
            <h4>Premium breakdown</h4>
            <PremiumSummary premium={currentTerms.premium} />
          </div>
          <div>
            <h4>Cover details</h4>
            <p className="field__help">Policyholder: {currentTerms.holder.fullName}</p>
            <p className="field__help">Quote reference: {policy.quoteReference}</p>
            <h4>Optional extras</h4>
            {coverages.length === 0 ? (
              <p className="field__help">No optional extras selected.</p>
            ) : (
              <ul>
                {coverages.map((coverage) => (
                  <li key={coverage.id}>{coverage.name}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <div className="button-row">
        <button
          type="button"
          className="button button--secondary"
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? 'Hide details' : 'View details'}
        </button>
        <button
          type="button"
          className="button button--secondary"
          onClick={() => navigate(`/policies/${policy.policyNumber}`)}
        >
          Policy schedule
        </button>
        {status === 'active' && (
          <>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => navigate(`/policies/${policy.policyNumber}/change`)}
            >
              Change cover
            </button>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => navigate(`/policies/${policy.policyNumber}/proof`)}
            >
              Proof of insurance
            </button>
          </>
        )}
        <button
          type="button"
          className="button button--secondary"
          onClick={() => navigate(`/payments?policy=${policy.policyNumber}`)}
        >
          Payments
        </button>
        {status !== 'cancelled' && (
          <button
            ref={renewButton}
            type="button"
            className="button button--secondary"
            onClick={() => void beginConfirmation('renew')}
            disabled={!renewable || previewLoading}
            aria-expanded={confirmation === 'renew'}
            title={
              renewable
                ? `Renew for another ${POLICY_TERM_MONTHS} months`
                : `Renewal opens ${RENEWAL_WINDOW_DAYS} days before expiry`
            }
          >
            Renew
          </button>
        )}
        {status !== 'cancelled' && (
          <button
            ref={cancelButton}
            type="button"
            className="button button--danger"
            onClick={() => void beginConfirmation('cancel')}
            disabled={previewLoading}
            aria-expanded={confirmation === 'cancel'}
          >
            Cancel policy
          </button>
        )}
      </div>

      {confirmation === 'renew' && (
        <RenewalConfirmation
          premium={renewalPreview?.premium ?? null}
          startDate={renewalPreview?.startDate ?? null}
          paymentFrequency={renewalPreview?.paymentFrequency ?? null}
          terms={renewalPreview?.terms ?? null}
          currentPremium={currentTerms.premium.total}
          loading={previewLoading}
          error={previewError}
          onConfirm={confirmRenewal}
          onDismiss={closeConfirmation}
        />
      )}
      {confirmation === 'cancel' && (
        <ConfirmPanel
          label="Confirm cancellation"
          actions={
            <>
              <button
                type="button"
                className="button button--danger"
                onClick={confirmCancellation}
                disabled={!cancellationPreview || previewLoading}
              >
                Yes, cancel
              </button>
              <button
                type="button"
                className="button button--secondary"
                onClick={closeConfirmation}
                disabled={previewLoading}
              >
                Keep policy
              </button>
            </>
          }
        >
          <p>
            <strong>Cancel this policy?</strong> Cover ends immediately.
          </p>
          {previewLoading && <p className="field__help">Calculating the cancellation balance…</p>}
          {previewError && <p className="alert alert--error" role="alert">{previewError}</p>}
          {cancellationPreview && (
            <p className="field__help">
              {refundMessage(cancellationPreview.balance, cancellationPreview.claimMade)}
            </p>
          )}
        </ConfirmPanel>
      )}
    </article>
  )
}

/** `balance` is what the customer owes, or is owed when it is below zero. */
function refundMessage(balance: number, claimMade: boolean): string {
  if (balance < 0) {
    return `You will be refunded ${formatCurrency(-balance)} for the unused part of your cover.`
  }
  if (balance > 0) {
    return `You will owe ${formatCurrency(balance)} for ${
      claimMade
        ? 'the rest of this period of cover, because a claim has been made in it.'
        : 'the cover you have used and not yet paid for.'
    }`
  }
  return claimMade
    ? 'No refund is due because a claim has been made in this period of cover.'
    : 'No refund is due.'
}

function RenewalConfirmation({
  premium,
  startDate,
  paymentFrequency,
  terms,
  currentPremium,
  loading,
  error,
  onConfirm,
  onDismiss,
}: {
  premium: Policy['premium'] | null
  startDate: string | null
  paymentFrequency: RenewalPreview['paymentFrequency'] | null
  terms: RenewalPreview['terms'] | null
  currentPremium: number
  loading: boolean
  error: string | null
  onConfirm: () => void
  onDismiss: () => void
}) {
  const product = terms ? getProduct(terms.productId) : null
  const includedCoverages =
    product && terms
      ? product.coverages.filter((coverage) => terms.coverageIds.includes(coverage.id))
      : []
  let comparison = ', the same as now'
  if (premium && premium.total > currentPremium) {
    comparison = `, up from ${formatCurrency(currentPremium)}`
  } else if (premium && premium.total < currentPremium) {
    comparison = `, down from ${formatCurrency(currentPremium)}`
  }

  return (
    <ConfirmPanel
      label="Confirm renewal"
      actions={
        <>
          <button
            type="button"
            className="button"
            onClick={onConfirm}
            disabled={!premium || loading}
          >
            Confirm renewal
          </button>
          <button
            type="button"
            className="button button--secondary"
            onClick={onDismiss}
            disabled={loading}
          >
            Not now
          </button>
        </>
      }
    >
      <p>
        <strong>Renew for another {POLICY_TERM_MONTHS} months?</strong>{' '}
        {startDate
          ? `Your new cover starts on ${formatDate(startDate)}.`
          : 'Checking when your new cover will start.'}
      </p>
      {loading && <p className="field__help">Calculating the renewal price…</p>}
      {error && <p className="alert alert--error" role="alert">{error}</p>}
      {premium && (
        <p data-testid="renewal-price">
          The price for the year is <strong>{formatCurrency(premium.total)}</strong>
          {comparison}, or {formatCurrency(premium.monthly)} a month.
        </p>
      )}
      {premium && paymentFrequency && (
        <p data-testid="renewal-payment">
          {paymentFrequency === 'monthly'
            ? `The first monthly instalment of ${formatCurrency(premium.monthly)} will be taken when you renew.`
            : `The annual premium of ${formatCurrency(premium.total)} will be due when you renew.`}
        </p>
      )}
      {terms && product && (
        <p className="field__help">
          The renewed cover will include {formatWholeCurrency(terms.sumInsured)} for{' '}
          {product.sumInsured.label.toLowerCase()}, with a {formatWholeCurrency(terms.excess)} excess
          {includedCoverages.length > 0
            ? ` and ${includedCoverages.map((coverage) => coverage.name).join(', ')}`
            : ''}
          .
        </p>
      )}
      <p className="field__help">
        Renewal prices are worked out again with today&apos;s rates, your age when the new cover
        starts and the other policies you hold.
      </p>
    </ConfirmPanel>
  )
}

function QuoteCard({
  quote,
  status,
  onAccept,
  onDiscard,
}: {
  quote: Quote
  status: QuoteStatus
  onAccept: (frequency: PaymentFrequency) => void
  onDiscard: () => void
}) {
  const product = getProduct(quote.productId)
  const badge = quoteBadges[status]
  const [frequency, setFrequency] = useState<PaymentFrequency>('annual')

  return (
    <article className="card record">
      <div className="record__head">
        <ProductIcon productId={product.id} size={36} />
        <div className="record__title">
          <h3>{product.name}</h3>
          <span className="record__reference">
            {quote.reference} · {status === 'expired' ? 'expired' : 'expires'}{' '}
            {formatDate(quote.expiresAt)}
          </span>
        </div>
        <span className={badge.className}>{badge.label}</span>
      </div>
      <div className="record__meta">
        <div>
          {product.sumInsured.label}
          <strong>{formatWholeCurrency(quote.input.sumInsured)}</strong>
        </div>
        <div>
          Annual price
          <strong>{formatCurrency(quote.premium.total)}</strong>
        </div>
        <div>
          Monthly
          <strong>{formatCurrency(quote.premium.monthly)}</strong>
        </div>
      </div>
      {status === 'expired' && (
        <p className="field__help">
          This quote has expired and can no longer be bought. Get a new quote for today&apos;s
          price.
        </p>
      )}
      {status === 'unavailable' && (
        <p className="field__help">
          {product.name} is not on sale at the moment, so this quote cannot be bought.
        </p>
      )}
      {status === 'open' && (
        <div className="field field--inline">
          <label htmlFor={`frequency-${quote.id}`}>How to pay</label>
          <select
            id={`frequency-${quote.id}`}
            value={frequency}
            onChange={(event) => setFrequency(event.target.value as PaymentFrequency)}
          >
            {(['annual', 'monthly'] as const).map((option) => (
              <option key={option} value={option}>
                {paymentFrequencyLabels[option]}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="button-row">
        {status === 'open' && (
          <button type="button" className="button" onClick={() => onAccept(frequency)}>
            Buy this policy
          </button>
        )}
        {status === 'expired' && (
          <button
            type="button"
            className="button"
            onClick={() => navigate(`/quote/${quote.productId}`)}
          >
            Get a new quote
          </button>
        )}
        <button type="button" className="button button--secondary" onClick={onDiscard}>
          Discard quote
        </button>
      </div>
    </article>
  )
}
