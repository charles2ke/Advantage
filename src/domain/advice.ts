import { getProduct, products } from './catalog'
import { formatWholeCurrency } from './format'
import { loyaltyRate, ratePremium, roundCurrency } from './rating'
import { isProductEnabled, type PlatformSettings } from './settings'
import type { Applicant, Policy, Product, ProductId } from './types'

export interface CoverageGap {
  id: string
  title: string
  explanation: string
}

/** Rebuilding a whole house for less than this is unlikely. */
const LOW_HOUSE_SUM_INSURED = 150_000

/** Signs that a policy may not pay enough when it is needed, in plain language. */
export function coverageGaps(
  policy: Pick<
    Policy,
    'productId' | 'sumInsured' | 'coverageIds' | 'riskAnswers' | 'previousPeriods'
  >,
): CoverageGap[] {
  const gaps: CoverageGap[] = []
  const product = getProduct(policy.productId)
  const { riskAnswers, coverageIds, previousPeriods } = policy
  const isHouse = policy.productId === 'home' && ['terraced', 'detached'].includes(riskAnswers.propertyType)

  const previous = previousPeriods?.[previousPeriods.length - 1]
  if (policy.productId === 'home' && previous?.sumInsured === policy.sumInsured) {
    gaps.push({
      id: 'unchanged-sum-insured',
      title: `${product.sumInsured.label} has not changed since you renewed`,
      explanation: `It is still ${formatWholeCurrency(policy.sumInsured)}. Building costs and belongings usually go up, and a claim can never pay more than this amount.`,
    })
  }
  if (isHouse && policy.sumInsured < LOW_HOUSE_SUM_INSURED) {
    gaps.push({
      id: 'low-sum-insured',
      title: `${formatWholeCurrency(policy.sumInsured)} may be too little for a house`,
      explanation:
        'The amount should cover rebuilding the whole house and replacing what is in it, not what you paid for it.',
    })
  }
  if (isHouse && !coverageIds.includes('accidental')) {
    gaps.push({
      id: 'no-accidental-damage',
      title: 'Accidents at home are not covered',
      explanation:
        'Spills and breakages are common in a family home, and are only covered with the Accidental damage option.',
    })
  }
  if (policy.productId === 'auto' && riskAnswers.usage === 'business' && !coverageIds.includes('courtesy-car')) {
    gaps.push({
      id: 'no-courtesy-car',
      title: 'You would have no car while yours is repaired',
      explanation:
        'You use the vehicle for business, so being without it could cost you work. The Courtesy car option provides a replacement.',
    })
  }
  if (policy.productId === 'life' && !coverageIds.includes('critical-illness')) {
    gaps.push({
      id: 'no-critical-illness',
      title: 'Nothing is paid if you become seriously ill',
      explanation:
        'The policy pays out on death or terminal illness only. Critical illness cover also pays on diagnosis of a specified illness.',
    })
  }
  return gaps
}

export interface BundleOffer {
  productId: ProductId
  productName: string
  /** Rough yearly price on typical answers. */
  typicalPremium: number
  /** How much less that is than buying it without this policy. */
  saving: number
}

/** The answer closest to the standard rate, standing in for questions not asked yet. */
function typicalAnswers(product: Product): Record<string, string> {
  return Object.fromEntries(
    product.riskFactors.map((factor) => [
      factor.id,
      factor.options.reduce((best, option) =>
        Math.abs(option.multiplier - 1) < Math.abs(best.multiplier - 1) ? option : best,
      ).value,
    ]),
  )
}

/**
 * What holding this policy would save on each product the customer does not
 * have yet, as an estimate on typical answers. The saving comes from the loyalty
 * discount, so the offer always matches what the quote will charge.
 */
export function bundleOffers(options: {
  productId: ProductId
  applicant: Applicant
  existingPolicies: number
  heldProducts: ProductId[]
  settings: PlatformSettings
  now: Date
}): BundleOffer[] {
  const { productId, applicant, existingPolicies, heldProducts, settings, now } = options
  if (loyaltyRate(existingPolicies + 1, settings) <= loyaltyRate(existingPolicies, settings)) {
    return []
  }
  return products
    .filter(
      (product) =>
        product.id !== productId &&
        !heldProducts.includes(product.id) &&
        isProductEnabled(settings, product.id),
    )
    .map((product) => {
      const price = (policies: number) =>
        ratePremium(
          {
            productId: product.id,
            applicant,
            sumInsured: product.sumInsured.default,
            excess:
              product.excessOptions.find((option) => option.multiplier === 1)?.value ??
              product.excessOptions[0].value,
            coverageIds: [],
            riskAnswers: typicalAnswers(product),
            existingPolicies: policies,
          },
          now,
          settings,
        ).total
      const typicalPremium = price(existingPolicies + 1)
      return {
        productId: product.id,
        productName: product.name,
        typicalPremium,
        saving: roundCurrency(price(existingPolicies) - typicalPremium),
      }
    })
    .filter((offer) => offer.saving > 0)
}
