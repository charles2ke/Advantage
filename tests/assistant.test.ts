import { beforeEach, describe, expect, it } from 'vitest'
import {
  greeting,
  mainOptions,
  respond,
  startOfConversation,
  type AssistantReply,
} from '../src/domain/assistant'
import { appReducer, type AppAction } from '../src/state/appReducer'
import { emptyState, type AppState } from '../src/state/storage'

const bought = '2026-01-10T09:00:00.000Z'
const now = new Date('2026-03-20T09:00:00.000Z')

function buy(id: string, productId: 'auto' | 'home', frequency: 'annual' | 'monthly'): AppAction[] {
  return [
    {
      type: 'quote/created',
      id: `q-${id}`,
      now: bought,
      input: {
        productId,
        applicant: {
          fullName: 'Sam Okafor',
          email: 'sam@example.com',
          dateOfBirth: '1990-04-04',
          postcode: 'EH1 1AA',
        },
        sumInsured: productId === 'auto' ? 20000 : 250000,
        excess: 500,
        coverageIds: [],
        riskAnswers: {},
        existingPolicies: 0,
      },
    },
    { type: 'quote/accepted', id, quoteId: `q-${id}`, now: bought, frequency },
  ]
}

const one = buy('p1', 'auto', 'annual').reduce(appReducer, emptyState)
const two = buy('p2', 'home', 'monthly').reduce(appReducer, one)

/** Holds a conversation and returns the last reply. */
function talk(state: AppState, ...messages: string[]): AssistantReply {
  return messages.reduce<AssistantReply>(
    (last, message) => respond(last.conversation, message, state, now),
    greeting('Advantage'),
  )
}

describe('assistant', () => {
  let state: AppState
  beforeEach(() => {
    state = two
  })

  it('collects a claim one question at a time and hands it over without submitting it', () => {
    const reply = talk(
      state,
      'Make a claim',
      'Motor insurance ADV-AUTO-000001',
      'yesterday',
      'Someone hit the rear bumper in a car park.',
      '£1,250.50',
    )
    expect(reply.claim).toEqual({
      policyNumber: 'ADV-AUTO-000001',
      incidentDate: '2026-03-19',
      description: 'Someone hit the rear bumper in a car park.',
      amountClaimed: '1250.50',
    })
    expect(reply.links[0].path).toBe('/claims')
    expect(reply.text).toMatch(/nothing has been sent yet/i)
  })

  it('skips the policy question when there is only one policy', () => {
    expect(talk(one, 'I had an accident').conversation).toMatchObject({
      step: 'date',
      draft: { policyNumber: 'ADV-AUTO-000001' },
    })
  })

  it('reads numeric incident dates in the US market format', () => {
    const us = { ...one, settings: { ...one.settings, market: 'US' as const } }
    const reply = talk(us, 'Make a claim', '03/20/2026')
    expect(reply.conversation).toMatchObject({
      step: 'description',
      draft: { incidentDate: '2026-03-20' },
    })
  })

  it('uses the market number format without accepting malformed or ambiguous amounts', () => {
    const start = ['Make a claim', 'today', 'Someone hit the rear bumper in a car park.']
    const german = { ...one, settings: { ...one.settings, market: 'DE' as const } }
    const french = { ...one, settings: { ...one.settings, market: 'FR' as const } }
    expect(talk(german, ...start, '1.250,50').claim?.amountClaimed).toBe('1250.50')
    expect(talk(french, ...start, '1\u202f250,50').claim?.amountClaimed).toBe('1250.50')
    for (const [state, amount] of [
      [german, '1,250.50'], [one, '1.250,50'], [one, '450.999'],
      [one, '£450£'], [french, '1\t250,50'],
    ] as const) {
      expect(talk(state, ...start, amount).conversation.step).toBe('amount')
    }
  })

  it('checks each answer with the rules of the claim form and asks again', () => {
    const early = talk(one, 'Make a claim', '1 December 2025')
    expect(early.text).toMatch(/before the policy started/)
    expect(early.conversation.step).toBe('date')

    const short = talk(one, 'Make a claim', 'today', 'A bump')
    expect(short.text).toMatch(/at least 20 characters/)
    expect(short.conversation.step).toBe('description')

    const start = ['Make a claim', 'today', 'Someone hit the rear bumper in a car park.']
    for (const amount of ['0', '-5', '20001', 'a lot']) {
      const reply = talk(one, ...start, amount)
      expect(reply.claim).toBeUndefined()
      expect(reply.conversation.step).toBe('amount')
    }
  })

  it('keeps words that look like other questions in the description, and can be stopped', () => {
    const asked = talk(one, 'Make a claim', 'today', 'I was moving house and paid for a van, which broke.')
    expect(asked.conversation.step).toBe('amount')
    expect(talk(one, 'Make a claim', 'Stop').conversation).toEqual(startOfConversation)
  })

  it('says what is owed and what comes next', () => {
    // The February instalment is due and the March one is too; neither has been paid.
    const reply = talk(state, 'What do I owe?')
    expect(reply.text).toMatch(/^Home insurance ADV-HOME-\d+: £[\d.,]+ is due now\.$/)
    expect(talk(one, 'What do I owe?').text).toBe('You have nothing to pay.')
  })

  it('reports on claims', () => {
    expect(talk(one, 'Where is my claim?').text).toBe('You have not made any claims.')
    const claimed = appReducer(one, {
      type: 'claim/created',
      id: 'c1',
      now: now.toISOString(),
      input: {
        policyNumber: 'ADV-AUTO-000001',
        incidentDate: '2026-03-19',
        description: 'Someone hit the rear bumper in a car park.',
        amountClaimed: 900,
      },
    })
    expect(talk(claimed, 'Where is my claim?').text).toMatch(/^CLM-000001 is submitted\./)
  })

  it('leads to quotes, changes, proof and renewals', () => {
    expect(talk(state, 'Get a quote', 'Travel insurance').links[0].path).toBe('/quote/travel')
    expect(talk(state, 'I want to insure my car').links[0].path).toBe('/quote/auto')
    expect(talk(one, 'I am moving house').links[0].path).toBe('/policies/ADV-AUTO-000001/change')
    expect(talk(one, 'I need proof of cover').links[0].path).toBe('/policies/ADV-AUTO-000001/proof')
    expect(talk(one, 'When do I renew?').text).toMatch(/runs until 10 Jan 2027\.$/)
  })

  it('does not offer a product that is off sale', () => {
    const closed = {
      ...one,
      settings: { ...one.settings, enabledProducts: ['auto' as const] },
    }
    expect(talk(closed, 'Get a quote').options).toEqual(['Motor insurance'])
    expect(talk(closed, 'quote for travel').links).toEqual([])
  })

  it('answers with what it can do when it does not understand', () => {
    expect(talk(state, 'xyzzy').options).toEqual(mainOptions)
    expect(talk(emptyState, 'Make a claim').text).toMatch(/need a policy/)
  })
})
