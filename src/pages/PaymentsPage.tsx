import { useRef, useState, type FormEvent } from 'react'
import { PaymentMethodFields } from '../components/PaymentMethodFields'
import { getProduct } from '../domain/catalog'
import { formatCurrency, formatDate } from '../domain/format'
import {
  amountPaid,
  describePaymentMethod,
  describePaymentPlan,
  instalmentStatus,
  instalmentStatusLabels,
  isPaymentMethod,
  outstandingInstalments,
  paymentFrequencyLabels,
  type PaymentMethodDraft,
} from '../domain/payments'
import { policyPeriods } from '../domain/periods'
import type { Instalment, PaymentMethod, Policy } from '../domain/types'
import { navigate } from '../router'
import { useApp } from '../state/AppContext'

/** Instalments, payment history and the payment method for each policy. */
export function PaymentsPage({ policyNumber }: { policyNumber?: string }) {
  const { state } = useApp()
  const policies = policyNumber
    ? state.policies.filter((policy) => policy.policyNumber === policyNumber)
    : state.policies

  return (
    <div className="page">
      <header className="page__header">
        <h1>Payments</h1>
        <p>See what you have paid, what is coming up and anything that was missed.</p>
      </header>
      <div className="alert alert--info">
        This is a demonstration. Paying here only records the payment: no money is taken, and a
        missed payment does not end your cover.
      </div>
      {policyNumber && (
        <button type="button" className="button button--ghost" onClick={() => navigate('/payments')}>
          Show payments for every policy
        </button>
      )}
      {policies.length === 0 ? (
        <div className="card empty-state">
          <p>
            {policyNumber
              ? `We could not find policy ${policyNumber}.`
              : 'You have no policies to pay for yet.'}
          </p>
        </div>
      ) : (
        policies.map((policy) => <PolicyPayments key={policy.id} policy={policy} />)
      )}
    </div>
  )
}

function PolicyPayments({ policy }: { policy: Policy }) {
  const { dispatchAndWait } = useApp()
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pendingPayments, setPendingPayments] = useState<Set<string>>(() => new Set())
  const pendingRef = useRef(new Set<string>())
  const now = new Date()
  const owed = outstandingInstalments(policy, now).reduce((sum, { amount }) => sum + amount, 0)

  async function recordPayment(instalment: Instalment) {
    if (pendingRef.current.has(instalment.id)) {
      return
    }
    pendingRef.current.add(instalment.id)
    setPendingPayments(new Set(pendingRef.current))
    setNotice(null)
    setError(null)
    try {
      await dispatchAndWait({
        type: 'payment/made',
        policyId: policy.id,
        instalmentId: instalment.id,
        now: new Date().toISOString(),
      })
      setNotice(`Payment of ${formatCurrency(instalment.amount)} recorded.`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The payment could not be recorded.')
    } finally {
      pendingRef.current.delete(instalment.id)
      setPendingPayments(new Set(pendingRef.current))
    }
  }

  return (
    <section className="card section" aria-label={`Payments for ${policy.policyNumber}`}>
      <div className="section__title">
        <h2>{getProduct(policy.productId).name}</h2>
        <span className="record__reference">{policy.policyNumber}</span>
      </div>
      {owed > 0 && (
        <div className="alert alert--error">
          {formatCurrency(owed)} is due. Pay it below to bring this policy up to date.
        </div>
      )}
      {notice && (
        <div className="alert alert--success" role="status">
          {notice}
        </div>
      )}
      {error && (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      )}
      {policyPeriods(policy)
        .toReversed()
        .map((period) => (
          <div key={period.startDate} className="section">
            <h3>
              {formatDate(period.startDate)} – {formatDate(period.endDate)}
            </h3>
            {period.billing ? (
              <>
                <p className="field__help">
                  {paymentFrequencyLabels[period.billing.frequency]}: {describePaymentPlan(period)}.{' '}
                  {formatCurrency(amountPaid(period.billing))} paid so far.
                </p>
                <div className="table-wrapper">
                  <table className="table">
                    <thead>
                      <tr>
                        <th scope="col">Payment</th>
                        <th scope="col">Due</th>
                        <th scope="col">Amount</th>
                        <th scope="col">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {period.billing.instalments.map((instalment) => {
                        const status = instalmentStatus(instalment, now)
                        return (
                          <tr key={instalment.id}>
                            <td>{instalment.description}</td>
                            <td>{formatDate(instalment.dueDate)}</td>
                            <td>{formatCurrency(instalment.amount)}</td>
                            <td>
                              <span className={`badge badge--payment-${status}`}>
                                {instalmentStatusLabels[status]}
                              </span>{' '}
                              {instalment.paidAt && (
                                <span className="field__help">
                                  {formatDate(instalment.paidAt)}
                                  {instalment.paidWith &&
                                    `, ${describePaymentMethod(instalment.paidWith).toLowerCase()}`}
                                </span>
                              )}
                              {(status === 'due' || status === 'missed') && (
                                <button
                                  type="button"
                                  className="button button--small"
                                  aria-label={`Pay ${formatCurrency(instalment.amount)}, ${instalment.description}`}
                                  disabled={pendingPayments.has(instalment.id)}
                                  onClick={() => void recordPayment(instalment)}
                                >
                                  {pendingPayments.has(instalment.id) ? 'Recording…' : 'Pay now'}
                                </button>
                              )}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <p className="field__help">
                {formatCurrency(period.premium.total)} for the year. This cover was bought before
                payments were recorded, and counts as paid in full.
              </p>
            )}
          </div>
        ))}
      {(policy.status !== 'cancelled' || owed > 0) && (
        <PaymentMethodForm
          policy={policy}
          onSaved={() => setNotice('Payment method saved.')}
        />
      )}
    </section>
  )
}

function PaymentMethodForm({ policy, onSaved }: { policy: Policy; onSaved: () => void }) {
  const { dispatchAndWait } = useApp()
  const [draft, setDraft] = useState<PaymentMethodDraft | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)

  async function save(event: FormEvent) {
    event.preventDefault()
    if (savingRef.current) {
      return
    }
    const method = draft as PaymentMethod
    if (!isPaymentMethod(method)) {
      setError('Choose a card or bank account and enter its last four digits.')
      return
    }
    savingRef.current = true
    setSaving(true)
    setError(null)
    try {
      await dispatchAndWait({ type: 'policy/payment-method-set', policyId: policy.id, method })
      setDraft(null)
      onSaved()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The payment method could not be saved.')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return (
    <form onSubmit={(event) => void save(event)} noValidate>
      <h3>Payment method</h3>
      <p>{describePaymentMethod(policy.paymentMethod)}</p>
      {error && (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      )}
      {draft ? (
        <fieldset disabled={saving} style={{ border: 0, padding: 0, margin: 0 }}>
          <PaymentMethodFields id={`method-${policy.id}`} value={draft} onChange={setDraft} />
          <div className="button-row">
            <button type="submit" className="button" disabled={saving}>
              {saving ? 'Saving…' : 'Save payment method'}
            </button>
            <button
              type="button"
              className="button button--secondary"
              disabled={saving}
              onClick={() => {
                setDraft(null)
                setError(null)
              }}
            >
              Keep it as it is
            </button>
          </div>
        </fieldset>
      ) : (
        <button
          type="button"
          className="button button--secondary"
          onClick={() => setDraft(policy.paymentMethod ?? { type: '', lastFour: '' })}
        >
          {policy.paymentMethod ? 'Change payment method' : 'Add a payment method'}
        </button>
      )}
    </form>
  )
}
