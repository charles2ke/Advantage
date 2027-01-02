export type MarketId = 'GB' | 'IE' | 'US' | 'DE' | 'FR' | 'INTL'

/** What changes from one country to the next. Prices are still set in pounds. */
export interface Market {
  id: MarketId
  name: string
  /** Locale used to write dates and numbers. */
  locale: string
  postcodeLabel: string
  postcodeExample: string
  /** Shape a postcode must have. Unset when anything is accepted. */
  postcodePattern?: RegExp
  taxLabel: string
  /** Tax rate suggested when the market is chosen; the administrator can change it. */
  taxRate: number
}

export const markets: Market[] = [
  {
    id: 'GB',
    name: 'United Kingdom',
    locale: 'en-GB',
    postcodeLabel: 'Postcode',
    postcodeExample: 'SW1A 1AA',
    // The address lookup checks UK postcodes, and is a help rather than a gate.
    taxLabel: 'Insurance premium tax',
    taxRate: 0.12,
  },
  {
    id: 'IE',
    name: 'Ireland',
    locale: 'en-IE',
    postcodeLabel: 'Eircode',
    postcodeExample: 'D02 X285',
    postcodePattern: /^[A-Z]\d[\dW]\s?[A-Z\d]{4}$/i,
    taxLabel: 'Insurance levy',
    taxRate: 0.05,
  },
  {
    id: 'US',
    name: 'United States',
    locale: 'en-US',
    postcodeLabel: 'ZIP code',
    postcodeExample: '10001',
    postcodePattern: /^\d{5}(-\d{4})?$/,
    taxLabel: 'Premium tax',
    taxRate: 0.025,
  },
  {
    id: 'DE',
    name: 'Germany',
    locale: 'de-DE',
    postcodeLabel: 'Postcode (PLZ)',
    postcodeExample: '10115',
    postcodePattern: /^\d{5}$/,
    taxLabel: 'Insurance tax',
    taxRate: 0.19,
  },
  {
    id: 'FR',
    name: 'France',
    locale: 'fr-FR',
    postcodeLabel: 'Postcode (code postal)',
    postcodeExample: '75001',
    postcodePattern: /^\d{5}$/,
    taxLabel: 'Insurance tax',
    taxRate: 0.09,
  },
  {
    id: 'INTL',
    name: 'Anywhere else',
    locale: 'en-GB',
    postcodeLabel: 'Postcode',
    postcodeExample: '1010',
    taxLabel: 'Tax',
    taxRate: 0,
  },
]

export function isMarketId(value: unknown): value is MarketId {
  return markets.some((market) => market.id === value)
}

export function getMarket(id: MarketId): Market {
  return markets.find((market) => market.id === id) ?? markets[0]
}
