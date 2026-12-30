import { useMemo, useRef, useState } from 'react'
import { bundleOffers } from '../domain/advice'
import { formatCurrency, formatDate, formatWholeCurrency } from '../domain/format'
import { emptyPaymentMethod, isPaymentMethod, paymentFrequencyLabels } from '../domain/payments'
import { countPoliciesInForce, policyStatusOn } from '../domain/policies'
import { quoteStatus, ratePremium, validateApplicant, validateQuoteInput } from '../domain/rating'
import type {
  Applicant,
  NamedPerson,
  PaymentFrequency,
  PaymentMethod,
  Product,
  QuoteInput,
} from '../domain/types'
import { navigate } from '../router'
import { newId, useApp } from '../state/AppContext'
import type { AppAction } from '../state/appReducer'
import { RemoteError } from '../state/remote'
import { policyForQuote, savedApplicant } from '../state/selectors'
import { AdditionalPeopleFields } from './AdditionalPeopleFields'
import { AddressLookupField } from './AddressLookupField'
import { CoverageGaps } from './CoverageGaps'
import { ErrorSummary } from './ErrorSummary'
import { CurrencyConverter } from './CurrencyConverter'
import { PaymentMethodFields } from './PaymentMethodFields'
import { PremiumSummary } from './PremiumSummary'

const stepTitles = ['Your details', 'Your cover', 'Your quote']

const emptyApplicant: Applicant = {
  fullName: '',
  email: '',
  dateOfBirth: '',
  postcode: '',
}

function defaultExcess(product: Product): number {
  const middle = Math.floor((product.excessOptions.length - 1) / 2)
  return product.excessOptions[middle].value
}

export function QuoteWizard({ product }: { product: Product }) {
  const { state, dispatch, dispatchAndWait, retryRefresh } = useApp()
  const [step, setStep] = useState(0)
  // Returning customers start with the details from their last quote or policy.
  const [applicant, setApplicant] = useState<Applicant>(
    () => savedApplicant(state) ?? emptyApplicant,
  )
  const [prefilled, setPrefilled] = useState(() => savedApplicant(state) !== undefined)
  const [sumInsured, setSumInsured] = useState(product.sumInsured.default)
  const [excess, setExcess] = useState(() => defaultExcess(product))
  const [coverageIds, setCoverageIds] = useState<string[]>([])
  const [riskAnswers, setRiskAnswers] = useState<Record<string, string>>({})
  const [people, setPeople] = useState<NamedPerson[]>([])
  const [frequency, setFrequency] = useState<PaymentFrequency>('annual')
  const [paymentMethod, setPaymentMethod] = useState(emptyPaymentMethod)
  const [errors, setErrors] = useState<string[]>([])
  const [submissionError, setSubmissionError] = useState<string | null>(null)
  const [quoteId, setQuoteId] = useState<string | null>(null)
  const [pendingQuoteId, setPendingQuoteId] = useState<string | null>(null)
  const [uncertainQuote, setUncertainQuote] = useState<Extract<
    AppAction,
    { type: 'quote/created' }
  > | null>(null)
  const [creating, setCreating] = useState(false)
  const creatingRef = useRef(false)
  const retryingRef = useRef(false)

  const existingPolicies = countPoliciesInForce(state.policies, new Date())

  const input: QuoteInput = useMemo(
    () => ({
      productId: product.id,
      applicant,
      sumInsured,
      excess,
      coverageIds,
      riskAnswers,
      existingPolicies,
      ...(people.length > 0 ? { additionalPeople: people } : {}),
    }),
    [applicant, coverageIds, excess, existingPolicies, people, product.id, riskAnswers, sumInsured],
  )

  const livePremium = useMemo(() => ratePremium(input, new Date(), state.settings), [input, state.settings])
  const quote = state.quotes.find((candidate) => candidate.id === (pendingQuoteId ?? quoteId))
  const policy = quote ? policyForQuote(state, quote.reference) : undefined
  const status = quote ? quoteStatus(quote, state.settings, new Date()) : undefined
  const currentStep = pendingQuoteId && quote ? 2 : step
  const awaitingQuote = pendingQuoteId !== null && !quote

  const offers =
    currentStep === 2 && quote
      ? bundleOffers({
          productId: product.id,
          applicant: quote.input.applicant,
          // The policy just bought is the one the offers add to.
          existingPolicies: policy ? existingPolicies - 1 : existingPolicies,
          heldProducts: state.policies
            .filter((held) => policyStatusOn(held, new Date()) === 'active')
            .map((held) => held.productId),
          settings: state.settings,
          now: new Date(),
        })
      : []

  function updateApplicant(patch: Partial<Applicant>) {
    setApplicant((current) => ({ ...current, ...patch }))
  }

  function clearApplicant() {
    setApplicant(emptyApplicant)
    setPrefilled(false)
    document.getElementById('fullName')?.focus()
  }

  function toggleCoverage(coverageId: string) {
    setCoverageIds((current) =>
      current.includes(coverageId)
        ? current.filter((id) => id !== coverageId)
        : [...current, coverageId],
    )
  }

  function goToCover() {
    const found = validateApplicant(applicant, new Date(), state.settings)
    setErrors(found)
    if (found.length === 0) {
      setPrefilled(false)
      setStep(1)
    }
  }

  function goToStep(next: number) {
    if (pendingQuoteId && quote) {
      setQuoteId(pendingQuoteId)
      setPendingQuoteId(null)
      setUncertainQuote(null)
      creatingRef.current = false
    }
    setStep(next)
  }

  async function generateQuote() {
    if (creatingRef.current || pendingQuoteId) {
      return
    }
    const found = validateQuoteInput(input, new Date(), state.settings)
    setErrors(found)
    setSubmissionError(null)
    if (found.length > 0) {
      return
    }
    const id = newId()
    const action = { type: 'quote/created', id, input, now: new Date().toISOString() } as const
    creatingRef.current = true
    setCreating(true)
    try {
      await dispatchAndWait(action)
      setPendingQuoteId(id)
    } catch (reason) {
      if (
        reason instanceof RemoteError &&
        (reason.status === 0 || reason.status === 408 || reason.status >= 500)
      ) {
        setUncertainQuote(action)
        setPendingQuoteId(id)
      } else {
        creatingRef.current = false
        setSubmissionError(
          reason instanceof Error ? reason.message : 'Your quote could not be created. Try again.',
        )
      }
    } finally {
      setCreating(false)
    }
  }

  async function retryUncertainQuote() {
    if (!uncertainQuote || retryingRef.current) return
    retryingRef.current = true
    setCreating(true)
    try {
      await dispatchAndWait(uncertainQuote)
      setUncertainQuote(null)
    } catch {
      // The first request may still succeed, even if this retry was rejected.
      await retryRefresh().catch(() => false)
    } finally {
      retryingRef.current = false
      setCreating(false)
    }
  }

  function buyPolicy() {
    if (!quote) {
      return
    }
    const method = paymentMethod.type ? (paymentMethod as PaymentMethod) : undefined
    if (method && !isPaymentMethod(method)) {
      setErrors(['Enter the last four digits of your card or account.'])
      return
    }
    setErrors([])
    dispatch({
      type: 'quote/accepted',
      id: newId(),
      quoteId: quote.id,
      frequency,
      ...(method ? { paymentMethod: method } : {}),
      now: new Date().toISOString(),
    })
  }

  return (
    <div>
      <ol className="steps" aria-label={`Step ${currentStep + 1} of ${stepTitles.length}`}>
        {stepTitles.map((title, index) => {
          const done = index < currentStep
          const label = `Step ${index + 1} of ${stepTitles.length}: ${title}`
          return (
            <li
              key={title}
              className={done ? 'steps__item steps__item--done' : 'steps__item'}
              aria-current={index === currentStep ? 'step' : undefined}
            >
              {done && !policy ? (
                <button
                  type="button"
                  className="steps__link"
                  disabled={creating || awaitingQuote}
                  onClick={() => {
                    setErrors([])
                    setSubmissionError(null)
                    goToStep(index)
                  }}
                >
                  <span aria-hidden="true">✓</span> {index + 1}. {title}
                  <span className="visually-hidden"> — completed, go back to this step</span>
                </button>
              ) : (
                <span aria-label={label}>
                  {index + 1}. {title}
                </span>
              )}
            </li>
          )
        })}
      </ol>

      <ErrorSummary title="We need a few more details" errors={errors} />
      <ErrorSummary
        title="We could not create your quote"
        errors={submissionError ? [submissionError] : []}
      />

      <div className="grid grid--two">
        <div className="card">
          {currentStep === 0 && (
            <>
              <h2>About you</h2>
              {prefilled && (
                <div className="alert alert--info">
                  <p>
                    We have filled in your details from your last quote. Check they are still
                    correct.
                  </p>
                  <button type="button" className="button button--secondary" onClick={clearApplicant}>
                    Clear my details
                  </button>
                </div>
              )}
              <div className="field">
                <label htmlFor="fullName">Full name</label>
                <input
                  id="fullName"
                  type="text"
                  autoComplete="name"
                  value={applicant.fullName}
                  onChange={(event) => updateApplicant({ fullName: event.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="email">Email address</label>
                <input
                  id="email"
                  type="email"
                  autoComplete="email"
                  value={applicant.email}
                  onChange={(event) => updateApplicant({ email: event.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="dateOfBirth">Date of birth</label>
                <input
                  id="dateOfBirth"
                  type="date"
                  value={applicant.dateOfBirth}
                  onChange={(event) => updateApplicant({ dateOfBirth: event.target.value })}
                />
                <span className="field__help">You must be 18 or over to hold a policy.</span>
              </div>
              <AddressLookupField
                value={applicant.postcode}
                onChange={(postcode) => updateApplicant({ postcode })}
              />
              <div className="button-row">
                <button type="button" className="button" onClick={goToCover}>
                  Continue to cover
                </button>
              </div>
            </>
          )}

          {currentStep === 1 && (
            <>
              <h2>Choose your cover</h2>
              <fieldset
                disabled={creating || awaitingQuote}
                style={{ border: 0, padding: 0, margin: 0 }}
              >
              <div className="field">
                <label htmlFor="sumInsured">{product.sumInsured.label}</label>
                <input
                  id="sumInsured"
                  type="number"
                  min={product.sumInsured.min}
                  max={product.sumInsured.max}
                  step={product.sumInsured.step}
                  value={sumInsured}
                  onChange={(event) => setSumInsured(Number(event.target.value))}
                />
                <span className="field__help">
                  Between {formatWholeCurrency(product.sumInsured.min)} and{' '}
                  {formatWholeCurrency(product.sumInsured.max)}.
                </span>
              </div>

              {product.excessOptions.length > 1 && (
                <div className="field">
                  <label htmlFor="excess">Excess</label>
                  <select
                    id="excess"
                    value={excess}
                    onChange={(event) => setExcess(Number(event.target.value))}
                  >
                    {product.excessOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {formatWholeCurrency(option.value)}
                      </option>
                    ))}
                  </select>
                  <span className="field__help">
                    The amount you pay towards each claim. A higher excess lowers your premium.
                  </span>
                </div>
              )}

              {product.riskFactors.map((factor) => (
                <div className="field" key={factor.id}>
                  <label htmlFor={`risk-${factor.id}`}>{factor.label}</label>
                  <select
                    id={`risk-${factor.id}`}
                    value={riskAnswers[factor.id] ?? ''}
                    onChange={(event) =>
                      setRiskAnswers((current) => ({ ...current, [factor.id]: event.target.value }))
                    }
                  >
                    <option value="">Please choose…</option>
                    {factor.options.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <span className="field__help">{factor.help}</span>
                </div>
              ))}

              <AdditionalPeopleFields product={product} people={people} onChange={setPeople} />

              <fieldset>
                <legend>Optional extras</legend>
                {product.coverages.map((coverage) => (
                  <label className="checkbox-option" key={coverage.id}>
                    <input
                      type="checkbox"
                      checked={coverageIds.includes(coverage.id)}
                      onChange={() => toggleCoverage(coverage.id)}
                    />
                    <span>
                      <strong>{coverage.name}</strong>
                      <span className="checkbox-option__text"> — {coverage.description}</span>
                    </span>
                  </label>
                ))}
              </fieldset>

              <div className="button-row">
                <button type="button" className="button" onClick={() => void generateQuote()}>
                  {creating ? 'Creating your quote…' : 'See my price'}
                </button>
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => {
                    setErrors([])
                    setSubmissionError(null)
                    setStep(0)
                  }}
                >
                  Back
                </button>
              </div>
              </fieldset>
              {awaitingQuote && (
                <div className="alert alert--info" role="status">
                  <p>
                    {uncertainQuote
                      ? 'We could not confirm whether your quote was created. Check for it or retry the same request.'
                      : 'Your quote was saved, but its priced details are not yet available.'}
                  </p>
                  <button
                    type="button"
                    className="button button--secondary"
                    disabled={creating}
                    onClick={() => void retryRefresh()}
                  >
                    Retry loading quote
                  </button>
                  {uncertainQuote && (
                    <button
                      type="button"
                      className="button button--secondary"
                      disabled={creating}
                      onClick={() => void retryUncertainQuote()}
                    >
                      Retry same quote request
                    </button>
                  )}
                </div>
              )}
            </>
          )}

          {currentStep === 2 && quote && (
            <>
              <h2>Your quote is ready</h2>
              <p className="record__reference">
                Reference {quote.reference} · valid until {formatDate(quote.expiresAt)}
              </p>
              <PremiumSummary premium={quote.premium} />
              <CurrencyConverter amount={quote.premium.total} />
              {policy ? (
                <div className="alert alert--success" role="status">
                  <strong>Policy {policy.policyNumber} is now active.</strong>
                  <p>
                    Cover runs until {formatDate(policy.endDate)}. You can manage it from the
                    policies page.
                  </p>
                </div>
              ) : status !== 'open' ? (
                <>
                  <div className="alert alert--error" role="alert">
                    {status === 'expired'
                      ? 'This quote has expired and can no longer be bought.'
                      : `${product.name} is not on sale at the moment, so this quote cannot be bought.`}
                  </div>
                  <div className="button-row">
                    <button type="button" className="button" onClick={() => goToStep(1)}>
                      Get a new price
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <CoverageGaps cover={quote.input} />
                  <fieldset>
                    <legend>How would you like to pay?</legend>
                    {(['annual', 'monthly'] as const).map((option) => (
                      <label className="checkbox-option" key={option}>
                        <input
                          type="radio"
                          name="frequency"
                          checked={frequency === option}
                          onChange={() => setFrequency(option)}
                        />
                        <span>
                          <strong>{paymentFrequencyLabels[option]}</strong>
                          <span className="checkbox-option__text">
                            {' '}
                            —{' '}
                            {option === 'annual'
                              ? formatCurrency(quote.premium.total)
                              : `12 payments of ${formatCurrency(quote.premium.monthly)}`}
                          </span>
                        </span>
                      </label>
                    ))}
                  </fieldset>
                  <PaymentMethodFields
                    id="quote-payment"
                    optional
                    value={paymentMethod}
                    onChange={setPaymentMethod}
                  />
                  <div className="button-row">
                    <button type="button" className="button" onClick={buyPolicy}>
                      Buy this policy
                    </button>
                    <button
                      type="button"
                      className="button button--secondary"
                      onClick={() => goToStep(1)}
                    >
                      Change my cover
                    </button>
                  </div>
                </>
              )}
              {policy && (
                <div className="button-row">
                  <button
                    type="button"
                    className="button"
                    onClick={() => navigate('/policies')}
                  >
                    View my policies
                  </button>
                </div>
              )}
              {offers.length > 0 && (
                <section className="section" aria-label="Save by adding cover">
                  <h3>Save by adding cover</h3>
                  <p className="field__help">
                    Each policy you hold lowers the price of the next one. These are estimates for
                    typical answers.
                  </p>
                  <ul className="summary">
                    {offers.map((offer) => (
                      <li key={offer.productId}>
                        <a href={`#/quote/${offer.productId}`}>Add {offer.productName.toLowerCase()}</a>
                        <span>save about {formatCurrency(offer.saving)} a year</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </div>

        <aside className="card" aria-label="Price estimate">
          <h3>{product.name}</h3>
          <p className="field__help">{product.tagline}</p>
          {currentStep === 2 && quote ? (
            <ul className="summary">
              <li>
                <span>{product.sumInsured.label}</span>
                <span>{formatWholeCurrency(quote.input.sumInsured)}</span>
              </li>
              <li>
                <span>Excess</span>
                <span>{formatWholeCurrency(quote.input.excess)}</span>
              </li>
              <li className="summary__total">
                <span>Annual price</span>
                <span>{formatCurrency(quote.premium.total)}</span>
              </li>
            </ul>
          ) : (
            <>
              <div className="price-tag">
                <span className="price-tag__amount" data-testid="live-premium">
                  {formatCurrency(livePremium.total)}
                </span>
                <span>per year</span>
              </div>
              <p className="field__help">
                Live estimate — it updates as you answer the questions, and is confirmed when you
                request your quote.
              </p>
              <ul className="summary">
                <li>
                  <span>{product.sumInsured.label}</span>
                  <span>{formatWholeCurrency(sumInsured)}</span>
                </li>
                <li>
                  <span>Excess</span>
                  <span>{formatWholeCurrency(excess)}</span>
                </li>
                <li>
                  <span>Optional extras</span>
                  <span>{coverageIds.length}</span>
                </li>
                {existingPolicies > 0 && (
                  <li>
                    <span>Loyalty discount</span>
                    <span>-{formatCurrency(livePremium.loyaltyDiscount)}</span>
                  </li>
                )}
              </ul>
            </>
          )}
        </aside>
      </div>
    </div>
  )
}
