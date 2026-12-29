import { useState } from 'react'
import { getProduct } from '../domain/catalog'
import { formatDate, formatWholeCurrency } from '../domain/format'
import { periodOn, termsOn } from '../domain/periods'
import { policyStatusOn } from '../domain/policies'
import { downloadBlob } from '../download'
import { proofImage, type ProofDetails } from '../proof'
import { navigate } from '../router'
import { useApp } from '../state/AppContext'
import { policyByNumber } from '../state/selectors'

/** A card that shows a policy is in force today, to share, download or print. */
export function ProofPage({ policyNumber }: { policyNumber: string }) {
  const { state } = useApp()
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const now = new Date()
  const policy = policyByNumber(state, policyNumber)
  const period = policy && policyStatusOn(policy, now) === 'active' && periodOn(policy, now)
  const back = (
    <button type="button" className="button button--ghost" onClick={() => navigate('/policies')}>
      ← Back to your policies
    </button>
  )

  if (!policy || !period) {
    return (
      <div className="page">
        {back}
        <header className="page__header">
          <h1>Proof of insurance</h1>
          <p>
            {policy
              ? 'This policy is not active today, so there is nothing to prove.'
              : `We could not find policy ${policyNumber}.`}
          </p>
        </header>
      </div>
    )
  }

  const product = getProduct(policy.productId)
  const terms = termsOn(period, now)
  const details: ProofDetails = {
    brandName: state.settings.brandName,
    title: product.name,
    policyNumber: policy.policyNumber,
    rows: [
      { label: 'Policyholder', value: terms.holder.fullName },
      ...(terms.additionalPeople?.length
        ? [
            {
              label: 'Also covered',
              value: terms.additionalPeople.map((person) => person.fullName).join(', '),
            },
          ]
        : []),
      {
        label: 'Cover period',
        value: `${formatDate(period.startDate)} – ${formatDate(period.endDate)}`,
      },
      { label: product.sumInsured.label, value: formatWholeCurrency(terms.sumInsured) },
    ],
    note: `As recorded on ${formatDate(now.toISOString())}. Demonstration only: no real cover.`,
  }
  const fileName = `proof-${policy.policyNumber}.png`

  async function withImage(handle: (image: Blob) => Promise<void> | void) {
    setNotice(null)
    setError(null)
    try {
      await handle(await proofImage(details))
    } catch (caught) {
      // Closing the share sheet is not a problem.
      if (!(caught instanceof Error && caught.name === 'AbortError')) {
        setError(caught instanceof Error ? caught.message : 'The card could not be shared.')
      }
    }
  }

  function save(image: Blob) {
    downloadBlob(image, fileName)
    setNotice('The card has been downloaded.')
  }

  return (
    <div className="page">
      <div className="no-print">{back}</div>
      <header className="page__header no-print">
        <h1>Proof of insurance</h1>
        <p>Share this card with anyone who needs to see that you are covered.</p>
      </header>
      {notice && (
        <div className="alert alert--success no-print" role="status">
          {notice}
        </div>
      )}
      {error && (
        <div className="alert alert--error no-print" role="alert">
          {error}
        </div>
      )}
      <section className="proof" aria-label="Proof of insurance card">
        <header className="proof__head">
          <p>{details.brandName} · Proof of insurance</p>
          <h2>{details.title}</h2>
          <p>{details.policyNumber}</p>
        </header>
        <dl className="proof__rows">
          {details.rows.map((row) => (
            <div key={row.label}>
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          ))}
        </dl>
        <p className="proof__note">{details.note}</p>
      </section>
      <div className="button-row no-print">
        <button
          type="button"
          className="button"
          onClick={() =>
            void withImage(async (image) => {
              const files = [new File([image], fileName, { type: 'image/png' })]
              if (navigator.canShare?.({ files })) {
                await navigator.share({ files, title: `Proof of insurance ${policy.policyNumber}` })
              } else {
                save(image)
              }
            })
          }
        >
          Share proof
        </button>
        <button type="button" className="button button--secondary" onClick={() => void withImage(save)}>
          Download picture
        </button>
        <button type="button" className="button button--secondary" onClick={() => window.print()}>
          Print or save as PDF
        </button>
      </div>
    </div>
  )
}
