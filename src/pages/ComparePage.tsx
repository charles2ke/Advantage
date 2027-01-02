import { useState } from 'react'
import { getProduct } from '../domain/catalog'
import { formatCurrency, formatDate, formatWholeCurrency } from '../domain/format'
import { quoteStatus } from '../domain/rating'
import type { Quote } from '../domain/types'
import { navigate } from '../router'
import { useApp } from '../state/AppContext'
import { savedQuotes } from '../state/selectors'

const statusLabels = { open: 'Can be bought', expired: 'Expired', unavailable: 'Not on sale' }

/** Saved quotes next to each other in one table. */
export function ComparePage() {
  const { state } = useApp()
  const quotes = savedQuotes(state)
  const [chosen, setChosen] = useState<string[]>(() => quotes.slice(0, 3).map(({ id }) => id))
  const compared = quotes.filter((quote) => chosen.includes(quote.id))
  const now = new Date()

  const rows: { label: string; value: (quote: Quote) => string }[] = [
    { label: 'Yearly price', value: (quote) => formatCurrency(quote.premium.total) },
    { label: 'Monthly price', value: (quote) => formatCurrency(quote.premium.monthly) },
    {
      label: 'Cover',
      value: ({ productId, input }) =>
        `${getProduct(productId).sumInsured.label}: ${formatWholeCurrency(input.sumInsured)}`,
    },
    { label: 'Excess', value: (quote) => formatWholeCurrency(quote.input.excess) },
    {
      label: 'Optional extras',
      value: ({ productId, input }) =>
        getProduct(productId)
          .coverages.filter((coverage) => input.coverageIds.includes(coverage.id))
          .map((coverage) => coverage.name)
          .join(', ') || 'None',
    },
    {
      label: 'Other people covered',
      value: ({ input }) =>
        input.additionalPeople?.map((person) => person.fullName).join(', ') || 'None',
    },
    { label: 'Valid until', value: (quote) => formatDate(quote.expiresAt) },
    { label: 'Status', value: (quote) => statusLabels[quoteStatus(quote, state.settings, now)] },
  ]

  return (
    <div className="page">
      <button type="button" className="button button--ghost" onClick={() => navigate('/policies')}>
        ← Back to your policies
      </button>
      <header className="page__header">
        <h1>Compare quotes</h1>
        <p>See your saved quotes side by side.</p>
      </header>
      {quotes.length < 2 ? (
        <div className="card empty-state">
          <p>You need at least two saved quotes to compare.</p>
        </div>
      ) : (
        <>
          <fieldset>
            <legend>Quotes to compare</legend>
            {quotes.map((quote) => (
              <label className="checkbox-option" key={quote.id}>
                <input
                  type="checkbox"
                  checked={chosen.includes(quote.id)}
                  onChange={() =>
                    setChosen((current) =>
                      current.includes(quote.id)
                        ? current.filter((id) => id !== quote.id)
                        : [...current, quote.id],
                    )
                  }
                />
                <span>
                  {getProduct(quote.productId).name}, {quote.reference}
                </span>
              </label>
            ))}
          </fieldset>
          {compared.length > 0 && (
            <div className="card table-wrapper" tabIndex={0} role="region" aria-label="Comparison">
              <table className="table">
                <thead>
                  <tr>
                    <td />
                    {compared.map((quote) => (
                      <th scope="col" key={quote.id}>
                        {getProduct(quote.productId).name}
                        <br />
                        <span className="record__reference">{quote.reference}</span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.label}>
                      <th scope="row">{row.label}</th>
                      {compared.map((quote) => (
                        <td key={quote.id}>{row.value(quote)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  )
}
