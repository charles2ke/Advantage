export type ProductId = 'auto' | 'home' | 'life' | 'travel'

export interface RiskFactorOption {
  value: string
  label: string
  /** Multiplier applied to the base premium. 1 means no impact. */
  multiplier: number
}

export interface RiskFactorDefinition {
  id: string
  label: string
  help: string
  options: RiskFactorOption[]
}

export interface CoverageOption {
  id: string
  name: string
  description: string
  /** Fraction of the risk-adjusted premium added when the coverage is selected. */
  rate: number
}

export interface ExcessOption {
  value: number
  /** Multiplier applied when this excess (deductible) is chosen. */
  multiplier: number
}

export interface AgeBand {
  /** Upper bound of the band, inclusive. */
  maxAge: number
  multiplier: number
}

export interface Product {
  id: ProductId
  name: string
  tagline: string
  description: string
  benefits: string[]
  /** Flat premium component in currency units. */
  basePremium: number
  /** Premium added per 1,000 units of sum insured. */
  ratePerThousand: number
  minimumPremium: number
  sumInsured: {
    min: number
    max: number
    step: number
    default: number
    label: string
  }
  ageBands: AgeBand[]
  riskFactors: RiskFactorDefinition[]
  coverages: CoverageOption[]
  excessOptions: ExcessOption[]
  /** People who can be added to the policy besides the policyholder; unset when nobody can. */
  additionalPeople?: {
    /** What the product calls them, such as "named driver". */
    label: string
    max: number
    minAge: number
    /** Loading for each person added, as a fraction. */
    loading: number
  }
}

export interface Applicant {
  fullName: string
  email: string
  dateOfBirth: string
  postcode: string
}

/** Someone covered by the policy besides the policyholder, such as a named driver. */
export interface NamedPerson {
  fullName: string
  dateOfBirth: string
}

export interface QuoteInput {
  productId: ProductId
  applicant: Applicant
  sumInsured: number
  excess: number
  coverageIds: string[]
  /** Answers to the product risk questions, keyed by risk factor id. */
  riskAnswers: Record<string, string>
  /** Number of policies the customer already holds, used for the loyalty discount. */
  existingPolicies: number
  /** People covered besides the policyholder. */
  additionalPeople?: NamedPerson[]
}

export interface PremiumBreakdown {
  base: number
  riskAdjustment: number
  coverageAdditions: number
  excessAdjustment: number
  loyaltyDiscount: number
  netPremium: number
  tax: number
  total: number
  monthly: number
}

export interface Quote {
  id: string
  reference: string
  productId: ProductId
  createdAt: string
  expiresAt: string
  input: QuoteInput
  premium: PremiumBreakdown
}

export type PolicyStatus = 'active' | 'lapsed' | 'cancelled'

/** The parts of a policy that can be changed in the middle of a period of cover. */
export interface CoverTerms {
  holder: Applicant
  sumInsured: number
  excess: number
  coverageIds: string[]
  /** Answers to the product risk questions, kept so the policy can be re-rated at renewal. */
  riskAnswers: Record<string, string>
  /** People covered besides the policyholder. */
  additionalPeople?: NamedPerson[]
  /** Premium for the whole period on these terms. */
  premium: PremiumBreakdown
}

export interface EndorsementChange {
  label: string
  from: string
  to: string
}

/** A change made to a policy in the middle of a period of cover. */
export interface Endorsement {
  id: string
  /** When the change was agreed. */
  at: string
  /** First day the new terms apply to, at midnight UTC. */
  effectiveDate: string
  changes: EndorsementChange[]
  /** The terms this change replaced, which still apply to earlier incidents. */
  previousTerms: CoverTerms
  /** Pro rata premium for the rest of the period: positive to pay, negative to return. */
  adjustment: number
  /** Amount charged or refunded, including any monthly instalment loading. */
  chargedAmount?: number
}

export type PaymentFrequency = 'annual' | 'monthly'

/** How the policyholder pays. Only the last four digits are ever kept. */
export interface PaymentMethod {
  type: 'card' | 'bank_account'
  lastFour: string
}

export interface Instalment {
  id: string
  description: string
  dueDate: string
  /** Negative when it is money returned to the policyholder. */
  amount: number
  paidAt?: string
  paidWith?: PaymentMethod
}

export interface Billing {
  frequency: PaymentFrequency
  instalments: Instalment[]
}

/** One period of cover and the terms it is held on. */
export interface PolicyPeriod extends CoverTerms {
  startDate: string
  endDate: string
  endorsements?: Endorsement[]
  /** Instalments for the period. Policies saved by older versions have none. */
  billing?: Billing
}

/** A policy. Its own dates and terms are those of the latest period of cover. */
export interface Policy extends PolicyPeriod {
  id: string
  policyNumber: string
  productId: ProductId
  status: PolicyStatus
  /** Earlier periods of cover, oldest first. The last one can still be running after an early renewal. */
  previousPeriods?: PolicyPeriod[]
  paymentMethod?: PaymentMethod
  quoteReference: string
  /** When the policy was cancelled. Only set on cancelled policies. */
  cancelledAt?: string
  /** Premium returned to the policyholder on cancellation. Only set on cancelled policies. */
  refund?: number
}

export type ClaimStatus = 'submitted' | 'in_review' | 'approved' | 'declined' | 'settled'

export interface ClaimEvent {
  status: ClaimStatus
  note: string
  at: string
}

/** A photo or document added to a claim. The file itself is kept in a separate store. */
export interface ClaimAttachment {
  /** Key of the stored file. Unset when only the details were kept. */
  id?: string
  name: string
  /** MIME type reported by the browser; can be empty. */
  type: string
  /** Size in bytes. */
  size: number
}

export interface Claim {
  id: string
  reference: string
  policyNumber: string
  productId: ProductId
  incidentDate: string
  description: string
  amountClaimed: number
  status: ClaimStatus
  createdAt: string
  timeline: ClaimEvent[]
  /** Amount paid to the policyholder. Only set once the claim is settled. */
  settledAmount?: number
  /** Photos and documents added when the claim was made. */
  attachments?: ClaimAttachment[]
}
