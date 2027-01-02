import type { PaymentMethodDraft } from '../domain/payments'

/** How the customer pays. Only the last four digits are asked for, because no money is taken. */
export function PaymentMethodFields({
  id,
  value,
  optional = false,
  onChange,
}: {
  id: string
  value: PaymentMethodDraft
  /** Lets the customer leave it until later. */
  optional?: boolean
  onChange: (value: PaymentMethodDraft) => void
}) {
  return (
    <>
      <div className="field">
        <label htmlFor={`${id}-type`}>Payment method</label>
        <select
          id={`${id}-type`}
          value={value.type}
          onChange={(event) =>
            onChange({ ...value, type: event.target.value as PaymentMethodDraft['type'] })
          }
        >
          <option value="">{optional ? 'Add one later' : 'Please choose…'}</option>
          <option value="card">Card</option>
          <option value="bank_account">Bank account</option>
        </select>
      </div>
      {value.type && (
        <div className="field">
          <label htmlFor={`${id}-last-four`}>Last four digits</label>
          <input
            id={`${id}-last-four`}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            maxLength={4}
            value={value.lastFour}
            aria-describedby={`${id}-last-four-help`}
            onChange={(event) =>
              onChange({ ...value, lastFour: event.target.value.replace(/\D/g, '') })
            }
          />
          <span className="field__help" id={`${id}-last-four-help`}>
            Never enter the full number. No money is taken: this is a demonstration.
          </span>
        </div>
      )}
    </>
  )
}
