import { useRef, useState } from 'react'
import { AdditionalPeopleFields } from '../components/AdditionalPeopleFields'
import { AddressLookupField } from '../components/AddressLookupField'
import { ConfirmPanel } from '../components/ConfirmPanel'
import { CoverageGaps } from '../components/CoverageGaps'
import { ErrorSummary } from '../components/ErrorSummary'
import {
  previewAdjustment,
  validateAdjustment,
  type AdjustmentPreview,
  type PolicyAdjustment,
} from '../domain/adjustments'
import { getProduct } from '../domain/catalog'
import { formatCurrency, formatDate, formatWholeCurrency } from '../domain/format'
import { getMarket } from '../domain/markets'
import { countPoliciesInForce, policyStatusOn } from '../domain/policies'
import type { Policy } from '../domain/types'
import { navigate } from '../router'
import { newId, useApp } from '../state/AppContext'
import { policyByNumber } from '../state/selectors'
import { useRemote } from '../state/RemoteContext'
import { previewPolicyAdjustment } from '../state/remote'

type Topic = 'address' | 'people' | 'cover'

/** A guided change to a policy: choose what is changing, see the price, then confirm it. */
export function PolicyChangePage({ policyNumber }: { policyNumber: string }) {
  const { state } = useApp()
  const policy = policyByNumber(state, policyNumber)
  const active = policy && policyStatusOn(policy, new Date()) === 'active'

  return (
    <div className="page">
      <button type="button" className="button button--ghost" onClick={() => navigate('/policies')}>
        ← Back to your policies
      </button>
      <header className="page__header">
        <h1>Change your cover</h1>
        <p>
          {policy
            ? `${getProduct(policy.productId).name}, ${policy.policyNumber}`
            : `We could not find policy ${policyNumber}.`}
        </p>
      </header>
      {policy && !active && (
        <div className="alert alert--error" role="alert">
          Only an active policy can be changed.
        </div>
      )}
      {policy && active && <ChangeForm policy={policy} />}
    </div>
  )
}

function ChangeForm({ policy }: { policy: Policy }) {
  const { state, dispatchAndWait } = useApp()
  const { session } = useRemote()
  const product = getProduct(policy.productId)
  const [topic, setTopic] = useState<Topic | null>(null)
  const [draft, setDraft] = useState<PolicyAdjustment>({})
  const [errors, setErrors] = useState<string[]>([])
  const [preview, setPreview] = useState<AdjustmentPreview | null>(null)
  const [done, setDone] = useState<AdjustmentPreview | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const sumInsured = draft.sumInsured ?? policy.sumInsured
  const excess = draft.excess ?? policy.excess
  const coverageIds = draft.coverageIds ?? policy.coverageIds
  const people = draft.additionalPeople ?? policy.additionalPeople ?? []

  const topics: { id: Topic; title: string; help: string }[] = [
    { id: 'address', title: 'I am moving', help: 'Change the address and the answers that go with it.' },
    ...(product.additionalPeople
      ? [
          {
            id: 'people' as const,
            title: `Add or remove a ${product.additionalPeople.label}`,
            help: 'Change who is covered besides you.',
          },
        ]
      : []),
    {
      id: 'cover',
      title: 'Adjust how much I am covered for',
      help: `Change the ${product.sumInsured.label.toLowerCase()}, the excess or the optional extras.`,
    },
  ]

  function choose(next: Topic) {
    setTopic(next)
    setDraft({})
    setErrors([])
    setPreview(null)
    setDone(null)
  }

  function update(patch: PolicyAdjustment) {
    setDraft((current) => ({ ...current, ...patch }))
    setPreview(null)
  }

  /** Checks the change and works out its price. Null when it cannot be made. */
  async function rate(now: Date): Promise<AdjustmentPreview | null> {
    if (session) {
      try {
        const preview = await previewPolicyAdjustment(session, policy.policyNumber, draft)
        setErrors([])
        return preview
      } catch (error) {
        setErrors([error instanceof Error ? error.message : 'The server could not preview this change.'])
        return null
      }
    }

    const found = validateAdjustment(
      policy,
      draft,
      now,
      state.claims,
      state.settings,
      getMarket(state.settings.market).locale,
      countPoliciesInForce(state.policies, now, policy.id),
    )
    setErrors(found)
    if (found.length > 0) {
      return null
    }
    return previewAdjustment(policy, draft, {
      now,
      settings: state.settings,
      claims: state.claims,
      existingPolicies: countPoliciesInForce(state.policies, now, policy.id),
      locale: getMarket(state.settings.market).locale,
    })
  }

  async function confirm() {
    if (submittingRef.current) {
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    try {
      const now = new Date()
      const latest = await rate(now)
      // A price that moved since it was shown, for example past midnight, is shown again first.
      if (!latest || JSON.stringify(latest) !== JSON.stringify(preview)) {
        setPreview(latest)
        return
      }
      await dispatchAndWait({
        type: 'policy/adjusted',
        id: newId(),
        policyId: policy.id,
        change: draft,
        now: now.toISOString(),
        agreedPreview: latest,
      })
      setDone(latest)
      setTopic(null)
      setDraft({})
      setPreview(null)
    } catch (error) {
      setErrors([
        error instanceof Error ? error.message : 'Your change could not be saved. Try again.',
      ])
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  if (done) {
    return (
      <>
        <div className="alert alert--success" role="status">
          <strong>Your policy has been changed.</strong>
          <p>
            The new terms apply from {formatDate(done.effectiveDate)}. {amountMessage(done)}
          </p>
        </div>
        <div className="button-row">
          <button
            type="button"
            className="button"
            onClick={() => navigate(`/policies/${policy.policyNumber}`)}
          >
            See the updated schedule
          </button>
          <button type="button" className="button button--secondary" onClick={() => setDone(null)}>
            Make another change
          </button>
        </div>
      </>
    )
  }

  if (!topic) {
    return (
      <>
        <h2>What is changing?</h2>
        <div className="grid grid--products">
          {topics.map((option) => (
            <article className="card" key={option.id}>
              <p className="field__help">{option.help}</p>
              <button type="button" className="button" onClick={() => choose(option.id)}>
                {option.title}
              </button>
            </article>
          ))}
        </div>
        <CoverageGaps cover={policy} />
      </>
    )
  }

  return (
    <div className="card" aria-busy={submitting}>
      <h2>{topics.find((option) => option.id === topic)?.title}</h2>
      <ErrorSummary title="This change cannot be made yet" errors={errors} />
      <fieldset disabled={submitting} style={{ border: 0, padding: 0, margin: 0 }}>
        {topic === 'address' && (
          <>
            <AddressLookupField
              value={draft.postcode ?? policy.holder.postcode}
              onChange={(postcode) => update({ postcode })}
            />
            <p className="field__help">Check these answers are still right for the new address.</p>
            {product.riskFactors.map((factor) => (
              <div className="field" key={factor.id}>
                <label htmlFor={`risk-${factor.id}`}>{factor.label}</label>
                <select
                  id={`risk-${factor.id}`}
                  value={draft.riskAnswers?.[factor.id] ?? policy.riskAnswers[factor.id] ?? ''}
                  onChange={(event) =>
                    update({
                      riskAnswers: { ...draft.riskAnswers, [factor.id]: event.target.value },
                    })
                  }
                >
                  {!policy.riskAnswers[factor.id] && <option value="">Please choose…</option>}
                  {factor.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </>
        )}
        {topic === 'people' && (
          <AdditionalPeopleFields
            product={product}
            people={people}
            onChange={(additionalPeople) => update({ additionalPeople })}
          />
        )}
        {topic === 'cover' && (
          <>
            <div className="field">
              <label htmlFor="sumInsured">{product.sumInsured.label}</label>
              <input
                id="sumInsured"
                type="number"
                min={product.sumInsured.min}
                max={product.sumInsured.max}
                step={product.sumInsured.step}
                value={sumInsured}
                onChange={(event) => update({ sumInsured: Number(event.target.value) })}
              />
            </div>
            {product.excessOptions.length > 1 && (
              <div className="field">
                <label htmlFor="excess">Excess</label>
                <select
                  id="excess"
                  value={excess}
                  onChange={(event) => update({ excess: Number(event.target.value) })}
                >
                  {product.excessOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {formatWholeCurrency(option.value)}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <fieldset>
              <legend>Optional extras</legend>
              {product.coverages.map((coverage) => (
                <label className="checkbox-option" key={coverage.id}>
                  <input
                    type="checkbox"
                    checked={coverageIds.includes(coverage.id)}
                    onChange={() =>
                      update({
                        coverageIds: coverageIds.includes(coverage.id)
                          ? coverageIds.filter((id) => id !== coverage.id)
                          : [...coverageIds, coverage.id],
                      })
                    }
                  />
                  <span>
                    <strong>{coverage.name}</strong>
                    <span className="checkbox-option__text"> — {coverage.description}</span>
                  </span>
                </label>
              ))}
            </fieldset>
          </>
        )}
        {preview ? (
          <ConfirmPanel
            label="Confirm the change"
            actions={
              <>
                <button
                  type="button"
                  className="button"
                  onClick={() => void confirm()}
                  disabled={submitting}
                >
                  {submitting ? 'Saving…' : 'Confirm the change'}
                </button>
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => setPreview(null)}
                  disabled={submitting}
                >
                  Keep editing
                </button>
              </>
            }
          >
            {preview.periods.map((period) => (
              <section key={period.startDate}>
                <p>
                  <strong>
                    {preview.periods.length > 1
                      ? `Cover ${formatDate(period.startDate)}–${formatDate(period.endDate)}; changes from ${formatDate(period.effectiveDate)}`
                      : `From ${formatDate(period.effectiveDate)}`}
                  </strong>
                </p>
                {period.changes.length > 0 ? (
                  <ul>
                    {period.changes.map((change) => (
                      <li key={change.label}>
                        {change.label}: {change.from} → {change.to}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>No terms change for this period.</p>
                )}
                <p>
                  The yearly premium for this period goes from{' '}
                  {formatCurrency(period.before.premium.total)} to{' '}
                  {formatCurrency(period.after.premium.total)}.
                </p>
              </section>
            ))}
            <p data-testid="change-amount">
              <strong>{amountMessage(preview)}</strong>
            </p>
          </ConfirmPanel>
        ) : (
          <div className="button-row">
            <button
              type="button"
              className="button"
              onClick={async () => setPreview(await rate(new Date()))}
            >
              See what this costs
            </button>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => setTopic(null)}
            >
              Change something else
            </button>
          </div>
        )}
      </fieldset>
    </div>
  )
}

function amountMessage({ amount, refundWithheld }: AdjustmentPreview): string {
  if (amount > 0) {
    return `You pay ${formatCurrency(amount)} more for the rest of your cover.`
  }
  if (amount < 0) {
    return `You pay ${formatCurrency(-amount)} less for the rest of your cover.`
  }
  return refundWithheld
    ? 'Nothing is returned, because a claim has been made in this period of cover.'
    : 'There is nothing more to pay.'
}
