import { findProduct } from '../src/domain/catalog'
import type { ClaimInput } from '../src/domain/claims'
import { MAX_CLAIM_ATTACHMENTS } from '../src/domain/claims'
import { validateQuoteInput } from '../src/domain/rating'
import { isMarketId } from '../src/domain/markets'
import {
  defaultSettings,
  isProductEnabled,
  validateSettings,
  type PlatformSettings,
} from '../src/domain/settings'
import type { ClaimAttachment, ClaimStatus, QuoteInput } from '../src/domain/types'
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
  }
  const problems = validateQuoteInput(input, now)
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
  return value.map((attachment) => {
    const item = isRecord(attachment) ? attachment : {}
    const size = number(item.size, 'The attachment size', errors)
    if (size < 0 || !Number.isInteger(size)) {
      errors.push('The attachment size must be a whole number of bytes.')
    }
    return {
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
