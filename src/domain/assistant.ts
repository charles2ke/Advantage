import { getProduct, products } from './catalog'
import { findDate } from './claimEvidence'
import { claimStatusLabels, validateClaimInput, type ClaimInput } from './claims'
import { MS_PER_DAY } from './dates'
import { formatCurrency, formatDate } from './format'
import { getMarket } from './markets'
import { instalmentStatus, outstandingInstalments, policyInstalments } from './payments'
import { isRenewable, policyStatusOn } from './policies'
import { isProductEnabled, type PlatformSettings } from './settings'
import type { Claim, Policy } from './types'

export type ClaimDraft = Pick<ClaimInput, 'policyNumber' | 'incidentDate' | 'description'> & {
  amountClaimed: string
}

/** Where a conversation has got to. */
export interface Conversation {
  step: 'open' | 'policy' | 'date' | 'description' | 'amount' | 'product'
  draft: ClaimDraft
}

export interface AssistantReply {
  text: string
  /** Answers the customer can choose instead of typing. */
  options: string[]
  links: { label: string; path: string }[]
  conversation: Conversation
  /** The claim to carry over to the claim form, once every question is answered. */
  claim?: ClaimDraft
}

export interface AssistantRecords {
  settings: PlatformSettings
  policies: Policy[]
  claims: Claim[]
}

const emptyDraft: ClaimDraft = { policyNumber: '', incidentDate: '', description: '', amountClaimed: '' }

export const startOfConversation: Conversation = { step: 'open', draft: emptyDraft }

export const mainOptions = [
  'Make a claim',
  'Where is my claim?',
  'What do I owe?',
  'Get a quote',
  'Change my cover',
  'When do I renew?',
]

function reply(text: string, rest: Partial<AssistantReply> = {}): AssistantReply {
  return { text, options: [], links: [], conversation: startOfConversation, ...rest }
}

export function greeting(brandName: string): AssistantReply {
  return reply(
    `Hello. I am the ${brandName} assistant. I follow fixed rules and only use what is in your account. What do you need?`,
    { options: mainOptions },
  )
}

const policyLabel = (policy: Policy) => `${getProduct(policy.productId).name} ${policy.policyNumber}`

/** Finds the date in an answer, including "today" and "yesterday". */
function dateFrom(message: string, now: Date, locale: string): string | undefined {
  if (/\byesterday\b/i.test(message)) {
    return new Date(now.getTime() - MS_PER_DAY).toISOString().slice(0, 10)
  }
  if (/\btoday\b/i.test(message)) {
    return now.toISOString().slice(0, 10)
  }
  return findDate(message, locale)
}

function askPolicy(records: AssistantRecords): AssistantReply {
  const policies = records.policies.filter((policy) => policy.status !== 'cancelled')
  if (policies.length === 0) {
    return reply('You need a policy before you can make a claim.', {
      options: ['Get a quote'],
    })
  }
  if (policies.length === 1) {
    return askDate({ ...emptyDraft, policyNumber: policies[0].policyNumber }, policyLabel(policies[0]))
  }
  return reply('I am sorry to hear that. Which policy is it about?', {
    options: policies.map(policyLabel),
    conversation: { step: 'policy', draft: emptyDraft },
  })
}

function askDate(draft: ClaimDraft, label: string): AssistantReply {
  return reply(`I will help you claim on ${label}. When did it happen?`, {
    options: ['Today', 'Yesterday'],
    conversation: { step: 'date', draft },
  })
}

/** Checks one answer with the rules the claim form uses, treating later answers as fine. */
function problem(draft: ClaimDraft, records: AssistantRecords, now: Date): string | undefined {
  return validateClaimInput(
    {
      ...draft,
      description: draft.description || 'A description that has not been given yet.',
      amountClaimed: draft.amountClaimed ? Number(draft.amountClaimed) : 0.01,
    },
    records.policies.find((policy) => policy.policyNumber === draft.policyNumber),
    now,
    records.claims,
  )[0]
}

function claimAmount(message: string, locale: string): string | undefined {
  const parts = new Intl.NumberFormat(locale).formatToParts(1234.5)
  const group = parts.find((part) => part.type === 'group')?.value ?? ','
  const decimal = parts.find((part) => part.type === 'decimal')?.value ?? '.'
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const groupPattern = /\s/u.test(group) ? '[ \\u00a0\\u202f]' : escape(group)
  const decimalPattern = escape(decimal)
  const number = message.trim().replace(/^£\s*|\s*£$/, '')
  if (!new RegExp(`^(?:\\d+|\\d{1,3}(?:${groupPattern}\\d{3})+)(?:${decimalPattern}\\d{1,2})?$`, 'u').test(number)) {
    return undefined
  }
  const normalized = number.replace(new RegExp(groupPattern, 'gu'), '').replace(decimal, '.')
  return normalized
}

function continueClaim(
  { step, draft }: Conversation,
  message: string,
  records: AssistantRecords,
  now: Date,
): AssistantReply {
  const again = (text: string, options: string[] = []) =>
    reply(text, { options: [...options, 'Stop'], conversation: { step, draft } })

  if (step === 'policy') {
    const policy = records.policies.find(
      (candidate) =>
        candidate.status !== 'cancelled' &&
        message.toUpperCase().includes(candidate.policyNumber.toUpperCase()),
    )
    return policy
      ? askDate({ ...draft, policyNumber: policy.policyNumber }, policyLabel(policy))
      : again(
          'I could not find that policy. Choose one of these.',
          records.policies.filter(({ status }) => status !== 'cancelled').map(policyLabel),
        )
  }
  if (step === 'date') {
    const locale = getMarket(records.settings.market).locale
    const incidentDate = dateFrom(message, now, locale)
    if (!incidentDate) {
      return again('I need the full date, such as 14 March 2026.', ['Today', 'Yesterday'])
    }
    const next = { ...draft, incidentDate }
    const error = problem(next, records, now)
    return error
      ? again(`${error} Give me another date, or stop here.`)
      : reply(`${formatDate(incidentDate)}. Tell me what happened, and where.`, {
          conversation: { step: 'description', draft: next },
        })
  }
  if (step === 'description') {
    const next = { ...draft, description: message }
    const error = problem(next, records, now)
    return error
      ? again(error)
      : reply('How much are you claiming, in pounds?', {
          conversation: { step: 'amount', draft: next },
        })
  }
  const locale = getMarket(records.settings.market).locale
  const amount = claimAmount(message, locale)
  if (!amount) {
    return again(`I need an amount in the local number format, such as ${new Intl.NumberFormat(locale).format(1250.5)}.`)
  }
  const claim = { ...draft, amountClaimed: amount }
  const error = Number(amount) > 0 ? problem(claim, records, now) : 'Enter the amount you are claiming.'
  return error
    ? again(error)
    : reply(
        'That is everything I need. Check the claim form, add any photos or documents, and submit it there. Nothing has been sent yet.',
        { claim, links: [{ label: 'Check and submit my claim', path: '/claims' }] },
      )
}

function claimStatus({ claims }: AssistantRecords): AssistantReply {
  if (claims.length === 0) {
    return reply('You have not made any claims.', { options: ['Make a claim'] })
  }
  return reply(
    claims
      .slice(0, 5)
      .map((claim) => {
        const latest = claim.timeline[claim.timeline.length - 1]
        const paid =
          claim.settledAmount === undefined ? '' : ` ${formatCurrency(claim.settledAmount)} was paid.`
        return `${claim.reference} is ${claimStatusLabels[claim.status].toLowerCase()}. ${latest?.note ?? ''}${paid}`
      })
      .join('\n'),
    { links: [{ label: 'See my claims', path: '/claims' }] },
  )
}

function payments({ policies }: AssistantRecords, now: Date): AssistantReply {
  const lines = policies.flatMap((policy) => {
    const owed = outstandingInstalments(policy, now).reduce((sum, { amount }) => sum + amount, 0)
    if (owed > 0) {
      return [`${policyLabel(policy)}: ${formatCurrency(owed)} is due now.`]
    }
    const next = policyInstalments(policy)
      .filter((instalment) => instalmentStatus(instalment, now) === 'upcoming')
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0]
    return next
      ? [`${policyLabel(policy)}: ${formatCurrency(next.amount)} on ${formatDate(next.dueDate)}.`]
      : []
  })
  return reply(lines.join('\n') || 'You have nothing to pay.', {
    links: policies.length > 0 ? [{ label: 'See my payments', path: '/payments' }] : [],
  })
}

function renewals({ policies }: AssistantRecords, now: Date): AssistantReply {
  const lines = policies
    .filter((policy) => policy.status !== 'cancelled')
    .map((policy) =>
      policyStatusOn(policy, now) === 'lapsed'
        ? `${policyLabel(policy)} ended on ${formatDate(policy.endDate)}.`
        : `${policyLabel(policy)} runs until ${formatDate(policy.endDate)}${isRenewable(policy, now) ? ' and can be renewed now' : ''}.`,
    )
  return reply(lines.join('\n') || 'You have no policies to renew.', {
    links: lines.length > 0 ? [{ label: 'See my policies', path: '/policies' }] : [],
  })
}

function askProduct({ settings }: AssistantRecords): AssistantReply {
  return reply('What would you like to insure? I will take you to the right questions.', {
    options: products.filter(({ id }) => isProductEnabled(settings, id)).map(({ name }) => name),
    conversation: { step: 'product', draft: emptyDraft },
  })
}

const productWords: Record<string, RegExp> = {
  auto: /\b(motor|car|van|vehicle|auto)\b/i,
  home: /\b(home|house|flat|contents|buildings?)\b/i,
  life: /\blife\b/i,
  travel: /\b(travel|trip|holiday)\b/i,
}

function chooseProduct(message: string, records: AssistantRecords): AssistantReply | undefined {
  const product = products.find(({ id }) => productWords[id].test(message))
  if (!product) {
    return undefined
  }
  if (!isProductEnabled(records.settings, product.id)) {
    return reply(`${product.name} is not on sale at the moment.`, { options: ['Get a quote'] })
  }
  return reply(
    `${product.name}: ${product.description} You will give your details, choose your cover, then see the price.`,
    { links: [{ label: `Start my ${product.name.toLowerCase()} quote`, path: `/quote/${product.id}` }] },
  )
}

function policyLinks(records: AssistantRecords, now: Date, path: string): AssistantReply['links'] {
  return records.policies
    .filter((policy) => policyStatusOn(policy, now) === 'active')
    .map((policy) => ({ label: policyLabel(policy), path: `/policies/${policy.policyNumber}${path}` }))
}

/** Answers one message. The same message, records and date always give the same answer. */
export function respond(
  conversation: Conversation,
  input: string,
  records: AssistantRecords,
  now: Date,
): AssistantReply {
  const message = input.trim()
  if (/^(stop|start again|never ?mind)\W*$/i.test(message)) {
    return reply('No problem. What else do you need?', { options: mainOptions })
  }
  if (['policy', 'date', 'description', 'amount'].includes(conversation.step)) {
    return continueClaim(conversation, message, records, now)
  }
  if (conversation.step === 'product') {
    const chosen = chooseProduct(message, records)
    if (chosen) {
      return chosen
    }
  }

  if (/\bexcess\b/i.test(message)) {
    return reply(
      'The excess is the part of each claim you pay yourself. A higher excess lowers your premium.',
      { options: ['Get a quote', 'Change my cover'] },
    )
  }
  if (/\bclaims?\b/i.test(message)) {
    return /\b(where|status|progress|update|happening|news|track)\b/i.test(message)
      ? claimStatus(records)
      : askPolicy(records)
  }
  if (/\b(accident|crash(ed)?|stolen|theft|damaged?|broken?|burgl\w*|leak\w*|flood(ed)?)\b/i.test(message)) {
    return askPolicy(records)
  }
  if (/\b(owe|pay|paid|payments?|instalments?|bill)\b/i.test(message)) {
    return payments(records, now)
  }
  if (/\b(proof|certificate|evidence of cover)\b/i.test(message)) {
    const links = policyLinks(records, now, '/proof')
    return reply(
      links.length > 0 ? 'Which policy do you need proof of?' : 'You have no active policy to prove.',
      { links },
    )
  }
  if (/\b(renew\w*|expire\w*|run out|lapse\w*)\b/i.test(message)) {
    return renewals(records, now)
  }
  if (/\bcancel\w*\b/i.test(message)) {
    return reply('You can cancel from your policies. You see any refund or balance before you confirm.', {
      links: [{ label: 'See my policies', path: '/policies' }],
    })
  }
  if (/\b(quote|price|buy|insure|new policy)\b/i.test(message)) {
    return chooseProduct(message, records) ?? askProduct(records)
  }
  if (/\b(chang\w*|mov(e|ed|ing)|address|add|driver|partner|cover)\b/i.test(message)) {
    const links = policyLinks(records, now, '/change')
    return reply(
      links.length > 0
        ? 'You can change your address, who is covered, the amount, the excess or the extras. You see the price before you confirm. Which policy?'
        : 'You have no active policy to change.',
      { links, options: links.length > 0 ? [] : ['Get a quote'] },
    )
  }
  return reply(
    `I did not understand that. I can help with the things below, or you can write to ${records.settings.supportEmail}.`,
    { options: mainOptions },
  )
}
