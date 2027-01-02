import { describe, expect, it } from 'vitest'
import { adjustBilling } from '../src/domain/payments'
import type { Billing } from '../src/domain/types'

const now = new Date('2026-07-02T00:00:00.000Z')
const effectiveDate = new Date('2026-07-02T00:00:00.000Z')

describe('adjusting monthly billing', () => {
  it('redistributes rounding residue across positive instalments before refunding', () => {
    const billing: Billing = {
      frequency: 'monthly',
      instalments: [
        { id: 'one', description: 'Instalment 1 of 3', dueDate: '2026-08-01T00:00:00.000Z', amount: 1 },
        { id: 'two', description: 'Instalment 2 of 3', dueDate: '2026-09-01T00:00:00.000Z', amount: 0.01 },
        { id: 'three', description: 'Instalment 3 of 3', dueDate: '2026-10-01T00:00:00.000Z', amount: 1 },
      ],
    }

    const adjusted = adjustBilling(billing, -2.5, { id: 'rounding', now, effectiveDate })

    expect(adjusted.instalments).toEqual([
      {
        id: 'change-rounding',
        description: 'Refund for mid-term change',
        dueDate: effectiveDate.toISOString(),
        amount: -0.49,
        paidAt: now.toISOString(),
      },
    ])
  })

  it('redistributes credit only to unpaid eligible instalments and refunds any excess', () => {
    const billing: Billing = {
      frequency: 'monthly',
      instalments: [
        {
          id: 'paid',
          description: 'Instalment 1 of 4',
          dueDate: '2026-05-01T00:00:00.000Z',
          amount: 3,
          paidAt: '2026-05-01T00:00:00.000Z',
        },
        {
          id: 'past',
          description: 'Instalment 2 of 4',
          dueDate: '2026-06-01T00:00:00.000Z',
          amount: 2,
        },
        {
          id: 'future-one',
          description: 'Instalment 3 of 4',
          dueDate: '2026-08-01T00:00:00.000Z',
          amount: 0.5,
        },
        {
          id: 'future-two',
          description: 'Instalment 4 of 4',
          dueDate: '2026-09-01T00:00:00.000Z',
          amount: 0.5,
        },
      ],
    }

    const adjusted = adjustBilling(billing, -1.5, { id: 'excess', now, effectiveDate })

    expect(adjusted.instalments).toEqual([
      billing.instalments[0],
      billing.instalments[1],
      {
        id: 'change-excess',
        description: 'Refund for mid-term change',
        dueDate: effectiveDate.toISOString(),
        amount: -0.5,
        paidAt: now.toISOString(),
      },
    ])
  })
})
