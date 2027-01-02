import type { NamedPerson, Product } from '../domain/types'

/** The people covered besides the policyholder. Shows nothing for a product that covers only them. */
export function AdditionalPeopleFields({
  product,
  people,
  onChange,
}: {
  product: Product
  people: NamedPerson[]
  onChange: (people: NamedPerson[]) => void
}) {
  const rules = product.additionalPeople
  if (!rules) {
    return null
  }

  function update(index: number, patch: Partial<NamedPerson>) {
    onChange(people.map((person, position) => (position === index ? { ...person, ...patch } : person)))
  }

  return (
    <fieldset>
      <legend>Other people to cover</legend>
      <p className="field__help">
        You can add up to {rules.max} {rules.label}
        {rules.max === 1 ? '' : 's'}
        {rules.minAge > 0 ? ` aged ${rules.minAge} or over` : ''}.
        {rules.loading === 0 &&
          ' There is no separate per-person loading, though the price may still change based on ages and other details.'}
      </p>
      {people.map((person, index) => {
        const name = `${rules.label} ${index + 1}`
        return (
          <div className="person" key={index}>
            <div className="field">
              <label htmlFor={`person-${index}-name`}>Name of {name}</label>
              <input
                id={`person-${index}-name`}
                type="text"
                value={person.fullName}
                onChange={(event) => update(index, { fullName: event.target.value })}
              />
            </div>
            <div className="field">
              <label htmlFor={`person-${index}-birth`}>Birth date of {name}</label>
              <input
                id={`person-${index}-birth`}
                type="date"
                value={person.dateOfBirth}
                onChange={(event) => update(index, { dateOfBirth: event.target.value })}
              />
            </div>
            <button
              type="button"
              className="button button--ghost button--small"
              onClick={() => onChange(people.filter((_, position) => position !== index))}
            >
              Remove {name}
            </button>
          </div>
        )
      })}
      {people.length < rules.max && (
        <button
          type="button"
          className="button button--secondary button--small"
          onClick={() => onChange([...people, { fullName: '', dateOfBirth: '' }])}
        >
          Add a {rules.label}
        </button>
      )}
    </fieldset>
  )
}
