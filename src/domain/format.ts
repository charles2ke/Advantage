function createFormatters(locale: string) {
  return {
    currency: new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: 'GBP',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }),
    wholeCurrency: new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: 'GBP',
      maximumFractionDigits: 0,
    }),
    date: new Intl.DateTimeFormat(locale, {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    }),
    percent: new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }),
  }
}

let currentLocale = 'en-GB'
let formatters = createFormatters(currentLocale)

/** Sets how dates and numbers are written from now on, following the market sold in. */
export function setFormatLocale(locale: string): void {
  if (locale !== currentLocale) {
    formatters = createFormatters(locale)
    currentLocale = locale
  }
}

export function formatCurrency(value: number): string {
  return formatters.currency.format(value)
}

export function formatWholeCurrency(value: number): string {
  return formatters.wholeCurrency.format(value)
}

export function formatDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : formatters.date.format(date)
}

export function formatPercent(rate: number): string {
  return formatters.percent.format(rate)
}

/** A count with its noun, such as "1 policy" or "3 policies". */
export function formatCount(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`
}

/** A file size such as "820 bytes", "14 KB" or "1.2 MB". */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return formatCount(bytes, 'byte')
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
