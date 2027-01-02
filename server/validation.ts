import type { AdjustmentPreview, PolicyAdjustment } from '../src/domain/adjustments'
import type { RenewalPreview } from '../src/domain/policies'
import { findProduct } from '../src/domain/catalog'
import type { ClaimInput } from '../src/domain/claims'
import { MAX_CLAIM_ATTACHMENTS } from '../src/domain/claims'
import { isPaymentMethod } from '../src/domain/payments'
import { validateQuoteInput } from '../src/domain/rating'
import { isMarketId } from '../src/domain/markets'
import {
  defaultSettings,
  isProductEnabled,
  validateSettings,
  type PlatformSettings,
} from '../src/domain/settings'
import type {
  ClaimAttachment,
  ClaimStatus,
  NamedPerson,
  PaymentFrequency,
  PaymentMethod,
  QuoteInput,
} from '../src/domain/types'
import { integrationCatalog } from '../src/integrations/catalog'

/** The outcome of reading a request body: the parsed value or readable errors. */
export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: string[] }

const MAX_TEXT = 200
const MAX_DESCRIPTION = 5000
const MAX_NOTE = 1000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown, field: string, errors: string[], max = MAX_TEXT): string {
  if (typeof value !== 'string') {
    errors.push(`${field} must be text.`)
    return ''
  }
  if (value.length > max) {
    errors.push(`${field} must be no longer than ${max} characters.`)
  }
  return value
}

function number(value: unknown, field: string, errors: string[]): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    errors.push(`${field} must be a number.`)
    return 0
  }
  return value
}

function isDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(new Date(value).getTime())
}

const MAX_LIST = 100

function people(value: unknown, errors: string[]): NamedPerson[] {
  if (!Array.isArray(value) || value.length > MAX_LIST) {
    errors.push('The people to add must be a list.')
    return []
  }
  return value.map((entry) => {
    const person = isRecord(entry) ? entry : {}
    const fullName = text(person.fullName, 'The name of each person', errors)
    const dateOfBirth = text(person.dateOfBirth, 'The date of birth of each person', errors)
    if (!isDate(dateOfBirth)) {
      errors.push('Enter each date of birth as YYYY-MM-DD.')
    }
    return { fullName, dateOfBirth }
  })
}

function identifier(value: unknown, errors: string[]): string | undefined {
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'string' || !/^[\w.-]{1,64}$/.test(value)) {
    errors.push('An id is up to 64 letters, digits, dots, dashes and underscores.')
    return undefined
  }
  return value
}

function result<T>(value: T, errors: string[]): Parsed<T> {
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value }
}

/** Reads the id a client may choose for a new record, so it can refer to it before the reply. */
export function readOptionalId(body: unknown): Parsed<string | undefined> {
  const errors: string[] = []
  return result(isRecord(body) ? identifier(body.id, errors) : undefined, errors)
}

/**
 * Reads a quote request. Only the fields the platform knows are kept, every
 * answer must be one the product offers, and the loyalty discount is worked
 * out by the server rather than taken from the request.
 */
export function parseQuoteInput(
  body: unknown,
  settings: PlatformSettings,
  existingPolicies: number,
  now: Date,
): Parsed<QuoteInput> {
  if (!isRecord(body)) {
    return { ok: false, errors: ['Send the quote details as a JSON object.'] }
  }
  const product = typeof body.productId === 'string' ? findProduct(body.productId) : undefined
  if (!product) {
    return { ok: false, errors: ['Choose one of the products on sale.'] }
  }
  if (!isProductEnabled(settings, product.id)) {
    return { ok: false, errors: [`${product.name} is not on sale.`] }
  }

  const errors: string[] = []
  const applicant = isRecord(body.applicant) ? body.applicant : {}
  if (!isRecord(body.applicant)) {
    errors.push('Enter the details of the person to be insured.')
  }
  const fullName = text(applicant.fullName ?? '', 'The name', errors)
  const email = text(applicant.email ?? '', 'The email address', errors)
  const dateOfBirth = text(applicant.dateOfBirth ?? '', 'The date of birth', errors)
  const postcode = text(applicant.postcode ?? '', 'The postcode', errors, 16)
  if (dateOfBirth && !isDate(dateOfBirth)) {
    errors.push('Enter the date of birth as YYYY-MM-DD.')
  }

  const sumInsured = number(body.sumInsured, 'The sum insured', errors)
  const excess = number(body.excess, 'The excess', errors)
  if (!product.excessOptions.some((option) => option.value === excess)) {
    errors.push(
      `Choose an excess of ${product.excessOptions.map((option) => option.value).join(', ')}.`,
    )
  }

  const coverageIds: string[] = []
  if (body.coverageIds !== undefined) {
    if (!Array.isArray(body.coverageIds)) {
      errors.push('The optional cover must be a list.')
    } else {
      for (const id of body.coverageIds) {
        if (typeof id !== 'string' || !product.coverages.some((coverage) => coverage.id === id)) {
          errors.push(`${String(id).slice(0, 40)} is not optional cover for ${product.name}.`)
        } else if (!coverageIds.includes(id)) {
          coverageIds.push(id)
        }
      }
    }
  }

  const answers = isRecord(body.riskAnswers) ? body.riskAnswers : {}
  const riskAnswers: Record<string, string> = {}
  for (const factor of product.riskFactors) {
    const answer = Object.hasOwn(answers, factor.id) ? answers[factor.id] : undefined
    if (typeof answer === 'string') {
      riskAnswers[factor.id] = answer
    }
  }

  const additionalPeople =
    body.additionalPeople === undefined ? [] : people(body.additionalPeople, errors)

  if (errors.length > 0) {
    return { ok: false, errors }
  }
  const input: QuoteInput = {
    productId: product.id,
    applicant: { fullName, email, dateOfBirth, postcode },
    sumInsured,
    excess,
    coverageIds,
    riskAnswers,
    existingPolicies,
    ...(additionalPeople.length > 0 ? { additionalPeople } : {}),
  }
  const problems = validateQuoteInput(input, now, settings)
  return problems.length > 0 ? { ok: false, errors: problems } : { ok: true, value: input }
}

function parseAttachments(value: unknown, errors: string[]): ClaimAttachment[] {
  if (value === undefined) {
    return []
  }
  if (!Array.isArray(value)) {
    errors.push('The attachments must be a list.')
    return []
  }
  if (value.length > MAX_CLAIM_ATTACHMENTS) {
    errors.push(`Add no more than ${MAX_CLAIM_ATTACHMENTS} photos or documents.`)
    return []
  }
  const ids = new Set<string>()
  return value.map((attachment) => {
    const item = isRecord(attachment) ? attachment : {}
    const size = number(item.size, 'The attachment size', errors)
    if (size < 0 || !Number.isInteger(size)) {
      errors.push('The attachment size must be a whole number of bytes.')
    }
    const id = identifier(item.id, errors)
    if (item.id === undefined) {
      errors.push('Each new attachment needs an id of its own.')
    }
    if (id !== undefined && ids.has(id)) {
      errors.push('Each attachment needs an id of its own.')
    }
    if (id !== undefined) {
      ids.add(id)
    }
    return {
      ...(id === undefined ? {} : { id }),
      name: text(item.name, 'The attachment name', errors),
      type: text(item.type ?? '', 'The attachment type', errors),
      size,
    }
  })
}

/** Reads a claim request; the claim rules themselves are checked against the policy. */
export function parseClaimInput(body: unknown): Parsed<ClaimInput> {
  if (!isRecord(body)) {
    return { ok: false, errors: ['Send the claim details as a JSON object.'] }
  }
  const errors: string[] = []
  const policyNumber = text(body.policyNumber, 'The policy number', errors, 40)
  const incidentDate = text(body.incidentDate, 'The incident date', errors)
  if (incidentDate && !isDate(incidentDate)) {
    errors.push('Enter the incident date as YYYY-MM-DD.')
  }
  const description = text(body.description, 'The description', errors, MAX_DESCRIPTION)
  const amountClaimed = number(body.amountClaimed, 'The amount claimed', errors)
  const attachments = parseAttachments(body.attachments, errors)
  if (errors.length > 0) {
    return { ok: false, errors }
  }
  return {
    ok: true,
    value: {
      policyNumber,
      incidentDate,
      description,
      amountClaimed,
      ...(attachments.length > 0 ? { attachments } : {}),
    },
  }
}

const claimStatuses: ClaimStatus[] = ['submitted', 'in_review', 'approved', 'declined', 'settled']

/** Reads a request to move a claim on to its next status. */
export function parseClaimAdvance(body: unknown): Parsed<{ status: ClaimStatus; note: string }> {
  if (!isRecord(body)) {
    return { ok: false, errors: ['Send the new status as a JSON object.'] }
  }
  const errors: string[] = []
  const status = claimStatuses.find((candidate) => candidate === body.status)
  if (!status) {
    errors.push(`The status must be one of ${claimStatuses.join(', ')}.`)
  }
  const note = text(body.note ?? '', 'The note', errors, MAX_NOTE).trim()
  return status && errors.length === 0 ? { ok: true, value: { status, note } } : { ok: false, errors }
}

/** Reads a complete set of platform settings and checks them with the admin portal rules. */
export function parseSettings(body: unknown): Parsed<PlatformSettings> {
  if (!isRecord(body)) {
    return { ok: false, errors: ['Send the settings as a JSON object.'] }
  }
  const errors: string[] = []
  const brandName = text(body.brandName, 'The platform name', errors, 80)
  const supportEmail = text(body.supportEmail, 'The support email address', errors)
  // Both were added later, so clients written before then can leave them out.
  const market = body.market === undefined ? defaultSettings.market : body.market
  if (!isMarketId(market)) {
    errors.push('Choose a country the platform supports.')
  }
  const taxLabel =
    body.taxLabel === undefined
      ? defaultSettings.taxLabel
      : text(body.taxLabel, 'The name of the tax', errors, 80)
  const taxRate = number(body.taxRate, 'Insurance premium tax', errors)
  const monthlyLoading = number(body.monthlyLoading, 'The monthly instalment loading', errors)
  const loyaltyDiscountPerPolicy = number(
    body.loyaltyDiscountPerPolicy,
    'The loyalty discount per policy',
    errors,
  )
  const maxLoyaltyDiscount = number(body.maxLoyaltyDiscount, 'The maximum loyalty discount', errors)
  const quoteValidityDays = number(body.quoteValidityDays, 'Quote validity', errors)

  const enabledProducts: PlatformSettings['enabledProducts'] = []
  if (!Array.isArray(body.enabledProducts)) {
    errors.push('The products on sale must be a list.')
  } else {
    for (const id of body.enabledProducts) {
      const product = typeof id === 'string' ? findProduct(id) : undefined
      if (!product) {
        errors.push(`${String(id).slice(0, 40)} is not a product of this platform.`)
      } else if (!enabledProducts.includes(product.id)) {
        enabledProducts.push(product.id)
      }
    }
  }

  const stored = isRecord(body.integrations) ? body.integrations : {}
  const integrations = Object.fromEntries(
    integrationCatalog.map((integration) => {
      const config = Object.hasOwn(stored, integration.id) ? stored[integration.id] : undefined
      const item = isRecord(config) ? config : {}
      if (typeof item.enabled !== 'boolean') {
        errors.push(`Say whether the ${integration.name} integration is turned on.`)
      }
      return [
        integration.id,
        {
          enabled: item.enabled === true,
          baseUrl: text(item.baseUrl, `The ${integration.name} endpoint`, errors, 500),
        },
      ]
    }),
  ) as PlatformSettings['integrations']

  if (errors.length > 0 || !isMarketId(market)) {
    return { ok: false, errors }
  }
  const settings: PlatformSettings = {
    brandName: brandName.trim(),
    supportEmail: supportEmail.trim(),
    market,
    taxLabel: taxLabel.trim(),
    taxRate,
    monthlyLoading,
    loyaltyDiscountPerPolicy,
    maxLoyaltyDiscount,
    quoteValidityDays,
    enabledProducts,
    integrations,
  }
  const problems = validateSettings(settings)
  return problems.length > 0 ? { ok: false, errors: problems } : { ok: true, value: settings }
}

/** Reads how a quote is to be paid. An empty body buys it with one yearly payment. */
export function parseAcceptance(
  body: unknown,
): Parsed<{ id?: string; frequency?: PaymentFrequency; paymentMethod?: PaymentMethod }> {
  if (!isRecord(body)) {
    return { ok: false, errors: ['Send the payment choice as a JSON object.'] }
  }
  const errors: string[] = []
  const id = identifier(body.id, errors)
  const frequency = body.frequency
  if (frequency !== undefined && frequency !== 'annual' && frequency !== 'monthly') {
    return { ok: false, errors: [...errors, 'The payment frequency must be annual or monthly.'] }
  }
  let paymentMethod: PaymentMethod | undefined
  if (body.paymentMethod !== undefined) {
    const parsed = parsePaymentMethod(body.paymentMethod)
    if (parsed.ok) {
      paymentMethod = parsed.value
    } else {
      errors.push(...parsed.errors)
    }
  }
  return result({ id, frequency, paymentMethod }, errors)
}

/** Reads a payment method. Anything longer than four digits is refused, so no card number is kept. */
export function parsePaymentMethod(body: unknown): Parsed<PaymentMethod> {
  const { type, lastFour } = isRecord(body) ? body : {}
  const method = { type, lastFour } as PaymentMethod
  return typeof lastFour === 'string' && isPaymentMethod(method)
    ? { ok: true, value: method }
    : {
        ok: false,
        errors: ['Send the type of payment method (card or bank_account) and its last four digits only.'],
      }
}

export function parseInstalmentId(body: unknown): Parsed<string> {
  const errors: string[] = []
  const id = text(isRecord(body) ? body.instalmentId : undefined, 'The instalmentId', errors)
  return result(id, errors)
}

/** Reads the price the customer agreed to in a cancellation or renewal preview. */
export function parseAgreedBalance(body: unknown): Parsed<number> {
  const errors: string[] = []
  if (!isRecord(body)) {
    return { ok: false, errors: ['Send the agreed price as a JSON object.'] }
  }
  if (!hasOnlyKeys(body, ['agreedBalance'])) {
    errors.push('The cancellation agreement contains an unknown field.')
  }
  const value = number(body.agreedBalance, 'The agreed balance', errors)
  return result(value, errors)
}

/** Reads the complete renewal preview the customer confirmed. */
export function parseAgreedRenewal(body: unknown): Parsed<RenewalPreview> {
  if (!isRecord(body) || !isRecord(body.agreedPremium)) {
    return {
      ok: false,
      errors: ['Send the agreed renewal preview as a JSON object.'],
    }
  }
  const agreement = body.agreedPremium
  const errors: string[] = []
  if (
    !hasOnlyKeys(agreement, [
      'premium',
      'previewedAt',
      'lapsed',
      'startDate',
      'endDate',
      'paymentFrequency',
      'terms',
    ])
  ) {
    errors.push('The agreed renewal preview contains an unknown field.')
  }
  if (!hasOnlyKeys(body, ['agreedPremium'])) {
    errors.push('The renewal agreement contains an unknown field.')
  }
  const premiumFields = [
    'base',
    'riskAdjustment',
    'coverageAdditions',
    'excessAdjustment',
    'loyaltyDiscount',
    'netPremium',
    'tax',
    'total',
    'monthly',
  ] as const
  const rawPremium = isRecord(agreement.premium) ? agreement.premium : {}
  if (
    Object.keys(rawPremium).length === 0 ||
    !hasOnlyKeys(rawPremium, premiumFields) ||
    premiumFields.some(
      (field) => {
        const value = rawPremium[field]
        return typeof value !== 'number' || !Number.isFinite(value)
      },
    )
  ) {
    errors.push('The agreed premium breakdown is not valid.')
  }
  const premium = Object.fromEntries(
    premiumFields.map((field) => [
      field,
      number(rawPremium[field], `The ${field}`, errors),
    ]),
  )

  const previewedAt = text(agreement.previewedAt, 'The preview time', errors)
  const startDate = text(agreement.startDate, 'The renewal start date', errors)
  const endDate = text(agreement.endDate, 'The renewal end date', errors)
  if (
    !isIsoTimestamp(previewedAt) ||
    !isIsoTimestamp(startDate) ||
    !isIsoTimestamp(endDate)
  ) {
    errors.push('The agreed renewal dates are not valid.')
  }
  const paymentFrequency = agreement.paymentFrequency
  if (paymentFrequency !== 'annual' && paymentFrequency !== 'monthly') {
    errors.push('The agreed payment frequency is not valid.')
  }
  if (typeof agreement.lapsed !== 'boolean') {
    errors.push('The agreed lapsed status must be true or false.')
  }

  const rawTerms = isRecord(agreement.terms) ? agreement.terms : {}
  const termKeys = [
    'productId',
    'holder',
    'sumInsured',
    'excess',
    'coverageIds',
    'riskAnswers',
    ...(rawTerms.additionalPeople === undefined ? [] : ['additionalPeople']),
  ]
  if (
    !isRecord(agreement.terms) ||
    !hasOnlyKeys(agreement.terms, termKeys) ||
    typeof rawTerms.productId !== 'string' ||
    !findProduct(rawTerms.productId)
  ) {
    errors.push('The agreed policy terms are not valid.')
  }

  const rawHolder = isRecord(rawTerms.holder) ? rawTerms.holder : {}
  const holderKeys = ['fullName', 'email', 'dateOfBirth', 'postcode']
  if (
    !isRecord(rawTerms.holder) ||
    !hasOnlyKeys(rawTerms.holder, holderKeys) ||
    holderKeys.some((key) => typeof rawHolder[key] !== 'string') ||
    !isDate(String(rawHolder.dateOfBirth ?? ''))
  ) {
    errors.push('The agreed policyholder details are not valid.')
  }
  const holder = {
    fullName: text(rawHolder.fullName, 'The policyholder name', errors),
    email: text(rawHolder.email, 'The policyholder email', errors),
    dateOfBirth: text(rawHolder.dateOfBirth, 'The policyholder date of birth', errors),
    postcode: text(rawHolder.postcode, 'The policyholder postcode', errors, 16),
  }
  const sumInsured = number(rawTerms.sumInsured, 'The agreed sum insured', errors)
  const excess = number(rawTerms.excess, 'The agreed excess', errors)
  const coverageIds = isStringList(rawTerms.coverageIds)
    ? rawTerms.coverageIds
    : (errors.push('The agreed optional cover must be a list.'), [])
  const rawAnswers = isRecord(rawTerms.riskAnswers) ? rawTerms.riskAnswers : {}
  if (
    !isRecord(rawTerms.riskAnswers) ||
    Object.keys(rawAnswers).length > MAX_LIST ||
    Object.values(rawAnswers).some((answer) => typeof answer !== 'string')
  ) {
    errors.push('The agreed risk answers are not valid.')
  }
  const riskAnswers = Object.fromEntries(
    Object.entries(rawAnswers).map(([key, answer]) => [
      key,
      text(answer, 'Each agreed risk answer', errors),
    ]),
  )
  const additionalPeople =
    rawTerms.additionalPeople === undefined
      ? undefined
      : people(rawTerms.additionalPeople, errors)
  if (
    Array.isArray(rawTerms.additionalPeople) &&
    rawTerms.additionalPeople.some(
      (person) =>
        !isRecord(person) ||
        !hasOnlyKeys(person, ['fullName', 'dateOfBirth']),
    )
  ) {
    errors.push('The agreed additional people contain an unknown field.')
  }

  return result(
    {
      premium: premium as unknown as RenewalPreview['premium'],
      previewedAt,
      lapsed: agreement.lapsed as boolean,
      startDate,
      endDate,
      paymentFrequency:
        paymentFrequency === 'monthly' ? 'monthly' : 'annual',
      terms: {
        productId: (findProduct(String(rawTerms.productId))?.id ?? '') as RenewalPreview['terms']['productId'],
        holder,
        sumInsured,
        excess,
        coverageIds,
        riskAnswers,
        ...(additionalPeople === undefined ? {} : { additionalPeople }),
      },
    },
    errors,
  )
}

function hasOnlyKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).every((key) => expected.includes(key))
}

function isIsoTimestamp(value: string): boolean {
  const date = new Date(value)
  return !Number.isNaN(date.getTime()) && date.toISOString() === value
}

/** Reads a mid-term change; the rules for each change are checked against the policy. */
export function parseAdjustment(
  body: unknown,
): Parsed<{
  id?: string
  change: PolicyAdjustment
  agreedPreview?: AdjustmentPreview
}> {
  if (!isRecord(body)) {
    return { ok: false, errors: ['Send the changes as a JSON object.'] }
  }
  const errors: string[] = []
  const id = identifier(body.id, errors)
  let agreedPreview: AdjustmentPreview | undefined
  if (body.agreedPreview !== undefined) {
    if (!isRecord(body.agreedPreview)) {
      errors.push('The agreed adjustment preview must be a JSON object.')
    } else {
      agreedPreview = body.agreedPreview as unknown as AdjustmentPreview
    }
  }
  const change: PolicyAdjustment = {}
  if (body.postcode !== undefined) {
    change.postcode = text(body.postcode, 'The postcode', errors, 16)
  }
  if (body.riskAnswers !== undefined) {
    const answers = isRecord(body.riskAnswers) ? Object.entries(body.riskAnswers) : []
    if (!isRecord(body.riskAnswers) || answers.length > MAX_LIST) {
      errors.push('The answers must be a JSON object.')
    } else {
      change.riskAnswers = Object.fromEntries(
        answers.map(([key, value]) => [key, text(value, 'Each answer', errors)]),
      )
    }
  }
  if (body.additionalPeople !== undefined) {
    change.additionalPeople = people(body.additionalPeople, errors)
  }
  if (body.sumInsured !== undefined) {
    change.sumInsured = number(body.sumInsured, 'The sum insured', errors)
  }
  if (body.excess !== undefined) {
    change.excess = number(body.excess, 'The excess', errors)
  }
  if (body.coverageIds !== undefined) {
    if (!isStringList(body.coverageIds)) {
      errors.push('The optional cover must be a list.')
    } else {
      change.coverageIds = [...new Set(body.coverageIds)]
    }
  }
  return result({ id, change, agreedPreview }, errors)
}

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_LIST &&
    value.every((item) => typeof item === 'string' && item.length <= MAX_TEXT)
  )
}

export function parseIds(body: unknown): Parsed<string[]> {
  return isRecord(body) && isStringList(body.ids)
    ? { ok: true, value: body.ids }
    : { ok: false, errors: [`Send up to ${MAX_LIST} ids as a list.`] }
}

const MIN_PASSWORD = 12
/** Long enough for any passphrase, short enough that hashing one is not a burden. */
const MAX_PASSWORD = 200

function newPassword(value: unknown, errors: string[]): string {
  const password = text(value, 'The password', errors, MAX_PASSWORD)
  if (password.length < MIN_PASSWORD) {
    errors.push(`Use a password of at least ${MIN_PASSWORD} characters.`)
  }
  return password
}

function emailAddress(value: unknown, errors: string[]): string {
  return text(value, 'The email address', errors).trim().toLowerCase()
}

export function parseRegistration(
  body: unknown,
): Parsed<{ name: string; email: string; password: string }> {
  const { name: rawName, email: rawEmail, password: rawPassword } = isRecord(body) ? body : {}
  const errors: string[] = []
  const name = text(rawName, 'Your name', errors).trim()
  const email = emailAddress(rawEmail, errors)
  const password = newPassword(rawPassword, errors)
  if (!name) {
    errors.push('Enter your name.')
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.push('Enter a valid email address.')
  }
  return result({ name, email, password }, errors)
}

export function parseLogin(body: unknown): Parsed<{ email: string; password: string }> {
  const { email: rawEmail, password: rawPassword } = isRecord(body) ? body : {}
  const errors: string[] = []
  const email = emailAddress(rawEmail, errors)
  const password = text(rawPassword, 'The password', errors, MAX_PASSWORD)
  return result({ email, password }, errors)
}

export function parseNewPassword(body: unknown): Parsed<string> {
  const errors: string[] = []
  return result(newPassword(isRecord(body) ? body.password : undefined, errors), errors)
}

export function parsePasswordChange(
  body: unknown,
): Parsed<{ currentPassword: string; password: string }> {
  const { currentPassword: current, password: next } = isRecord(body) ? body : {}
  const errors: string[] = []
  const currentPassword = text(current, 'The current password', errors, MAX_PASSWORD)
  const password = newPassword(next, errors)
  return result({ currentPassword, password }, errors)
}
