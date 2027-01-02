import { MAX_ATTACHMENT_BYTES, type ClaimInput } from './claims'

/** Claim form fields that could be read from a photo or document. */
export type ClaimDetails = Partial<
  Pick<ClaimInput, 'policyNumber' | 'incidentDate' | 'description' | 'amountClaimed'>
>

/** File types that can be added to a claim, for the file picker. */
export const CLAIM_ATTACHMENT_ACCEPT = 'image/*,.pdf,application/pdf,.txt,.csv,.eml,.md,text/*'

const MAX_DESCRIPTION_LENGTH = 1000

const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const monthPattern = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?'

/** A yyyy-mm-dd date, or undefined when the parts are not a real calendar date. */
function isoDate(year: number, month: number, day: number): string | undefined {
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    year < 1900 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined
  }
  return date.toISOString().slice(0, 10)
}

const unambiguousDatePattern = {
  // 2026-05-20, 2026/05/20
  pattern: /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/g,
  read: (match: RegExpExecArray) =>
    isoDate(Number(match[1]), Number(match[2]), Number(match[3])),
}

const writtenDatePatterns: { pattern: RegExp; read: (match: RegExpExecArray) => string | undefined }[] = [
  {
    // 20 May 2026, 20th May, 2026
    pattern: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${monthPattern},?\\s+(\\d{4})\\b`, 'gi'),
    read: (m) =>
      isoDate(Number(m[3]), monthNames.indexOf(m[2].toLowerCase()) + 1, Number(m[1])),
  },
  {
    // May 20, 2026
    pattern: new RegExp(`\\b${monthPattern}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'gi'),
    read: (m) =>
      isoDate(Number(m[3]), monthNames.indexOf(m[1].toLowerCase()) + 1, Number(m[2])),
  },
]

/** The first date written in the text, as yyyy-mm-dd. */
export function findDate(text: string, locale = 'en-GB'): string | undefined {
  const numericPattern = locale.toLowerCase().startsWith('en-us')
    ? {
        // 05/20/2026, 05-20-2026, 05.20.2026 (month first, as written in the US)
        pattern: /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/g,
        read: (match: RegExpExecArray) =>
          isoDate(Number(match[3]), Number(match[1]), Number(match[2])),
      }
    : {
        // 20/05/2026, 20-05-2026, 20.05.2026 (day first, as written in the UK)
        pattern: /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/g,
        read: (match: RegExpExecArray) =>
          isoDate(Number(match[3]), Number(match[2]), Number(match[1])),
      }
  const datePatterns = [unambiguousDatePattern, numericPattern, ...writtenDatePatterns]
  let found: { index: number; date: string } | undefined
  for (const { pattern, read } of datePatterns) {
    pattern.lastIndex = 0
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      const date = read(match)
      if (date) {
        if (!found || match.index < found.index) {
          found = { index: match.index, date }
        }
        break
      }
    }
  }
  return found?.date
}

const amountPattern = /\d[\d.,\p{Zs}]*/u
const currencyAmountPattern = /(?:£|\bGBP)\s*(\d[\d.,\p{Zs}]*)/giu
const foreignCurrency = /[€$¥₹₣₽₺₩₴₿]|\b(?:EUR|USD|CAD|AUD|NZD|CHF|JPY|CNY|INR|euro|euros|dollar|dollars)\b/iu
const foreignCurrencyBefore = /(?:[€$¥₹₣₽₺₩₴₿]|\b(?:EUR|USD|CAD|AUD|NZD|CHF|JPY|CNY|INR|euro|euros|dollar|dollars))\s*$/iu
const foreignCurrencyAfter = /^\s*(?:[€$¥₹₣₽₺₩₴₿]|(?:EUR|USD|CAD|AUD|NZD|CHF|JPY|CNY|INR|euro|euros|dollar|dollars)\b)/iu
const sterlingBefore = /(?:£|\bGBP)\s*$/iu
const sterlingAfter = /^\s*(?:£|GBP\b)/iu

function amountCurrency(text: string, start: number, end: number): 'foreign' | 'sterling' | 'unspecified' {
  const before = text.slice(Math.max(0, start - 64), start)
  const after = text.slice(end, end + 64)
  if (
    foreignCurrencyBefore.test(before.replace(sterlingBefore, '')) ||
    foreignCurrencyAfter.test(after.replace(sterlingAfter, ''))
  ) return 'foreign'
  if (sterlingBefore.test(before) || sterlingAfter.test(after)) return 'sterling'
  return 'unspecified'
}

function hasNumericContinuation(text: string, end: number): boolean {
  const suffix = text.slice(end, end + 16)
  return /^[-−–—+/'’]\s*\d/u.test(suffix) ||
    (end > 0 && !/\s/u.test(text[end - 1]) && /^\p{L}/u.test(suffix))
}

function negativeAmountPrefix(text: string, start: number): boolean {
  let end = start
  while (end > 0 && /\s/u.test(text[end - 1])) end -= 1
  if (text[end - 1] === '£' || text[end - 1] === '€') {
    end -= 1
  } else if (/^(GBP|EUR)$/i.test(text.slice(Math.max(0, end - 3), end))) {
    end -= 3
  }
  while (end > 0 && /\s/u.test(text[end - 1])) end -= 1
  return end > 0 && ['-', '−', '('].includes(text[end - 1])
}

function readAmount(match: string | undefined, locale: string): number | undefined {
  if (!match) {
    return undefined
  }
  const language = locale.toLowerCase().split('-')[0]
  if (!['en', 'de', 'fr'].includes(language)) {
    return undefined
  }
  const decimal = language === 'en' ? '.' : ','
  const grouping = language === 'en' ? ',' : language === 'de' ? '.' : ' '
  // French grouping spaces may be ordinary, non-breaking or narrow non-breaking.
  let number = match.trim().replace(/[\u00a0\u202f]/g, ' ')
  if (number.length > 128) {
    return undefined
  }
  // A full stop at the end of a sentence is not part of the amount.
  if (number.endsWith('.')) {
    number = number.slice(0, -1)
  }
  const parts = number.split(decimal)
  if (parts.length > 2 || (parts.length === 2 && !/^\d{1,2}$/.test(parts[1]))) {
    return undefined
  }
  const groups = parts[0].split(grouping)
  if (
    !/^\d+$/.test(groups[0]) ||
    (groups.length > 1 && (groups[0].length > 3 || groups.slice(1).some((group) => !/^\d{3}$/.test(group))))
  ) {
    return undefined
  }
  const value = Number(`${groups.join('')}.${parts[1] ?? '0'}`)
  return Number.isFinite(value) && value > 0 ? value : undefined
}

const dateLabels = /^(incident date|date of (the )?(incident|loss|accident|damage|event)|(loss|accident|event) date|date)$/
const descriptionLabels = /^(description|what happened|details|incident details|incident description|summary|circumstances)$/
/** Amount labels, most specific first. */
const amountLabels = [
  /^(amount claimed|claim amount|amount being claimed)$/,
  /^(grand total|total|total due|total amount|amount due|balance due|total to pay)$/,
  /^(amount|estimate|repair cost|cost|price)$/,
]

const labelledLine = /^\s*([a-z][a-z ()/.]{0,40}?)\s*:(.*)$/i

/**
 * Picks out claim details from the text of a document such as a repair
 * invoice, a police report or the customer's own notes. Only policies the
 * customer holds are recognised.
 */
export function extractClaimDetails(text: string, policyNumbers: string[], locale = 'en-GB'): ClaimDetails {
  const details: ClaimDetails = {}
  const containsForeignCurrency = foreignCurrency.test(text)
  const known = new Set(policyNumbers.map((number) => number.toUpperCase()))
  for (const match of text.matchAll(/\bADV-[A-Z]+-\d{6}\b/gi)) {
    const number = match[0].toUpperCase()
    if (known.has(number)) {
      details.policyNumber = number
      break
    }
  }

  let amountRank = amountLabels.length
  let firstPlainLine: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const labelled = labelledLine.exec(line)
    const value = labelled?.[2].trim()
    if (!labelled || !value) {
      const plain = line.trim()
      if (!firstPlainLine && plain.length >= 20 && /[a-z]/i.test(plain) && plain.includes(' ')) {
        firstPlainLine = plain
      }
      continue
    }
    const label = labelled[1].toLowerCase().replace(/\s+/g, ' ').replace(/\.$/, '').trim()
    if (!details.incidentDate && dateLabels.test(label)) {
      details.incidentDate = findDate(value, locale)
    } else if (!details.description && descriptionLabels.test(label)) {
      details.description = value.slice(0, MAX_DESCRIPTION_LENGTH)
    } else {
      const rank = amountLabels.findIndex((pattern) => pattern.test(label))
      const match = rank >= 0 && rank < amountRank ? amountPattern.exec(value) : null
      const currency = match && amountCurrency(value, match.index, match.index + match[0].length)
      const amount = match &&
        currency !== 'foreign' &&
        (currency === 'sterling' || !containsForeignCurrency) &&
        !negativeAmountPrefix(value, match.index) &&
        !hasNumericContinuation(value, match.index + match[0].length)
        ? readAmount(match[0], locale)
        : undefined
      if (amount !== undefined) {
        details.amountClaimed = amount
        amountRank = rank
      }
    }
  }

  details.incidentDate ??= findDate(text, locale)
  if (details.amountClaimed === undefined) {
    // Without a labelled amount, the largest sum in the document is usually its total.
    for (const match of text.matchAll(currencyAmountPattern)) {
      const amount =
        amountCurrency(text, match.index, match.index + match[0].length) === 'foreign' ||
        negativeAmountPrefix(text, match.index) || hasNumericContinuation(text, match.index + match[0].length)
          ? undefined
          : readAmount(match[1], locale)
      if (amount !== undefined && (details.amountClaimed === undefined || amount > details.amountClaimed)) {
        details.amountClaimed = amount
      }
    }
  }
  if (!details.description && firstPlainLine) {
    details.description = firstPlainLine.slice(0, MAX_DESCRIPTION_LENGTH)
  }

  return Object.fromEntries(
    Object.entries(details).filter(([, value]) => value !== undefined),
  ) as ClaimDetails
}

function ascii(view: DataView, offset: number, length: number): string {
  let text = ''
  for (let index = 0; index < length; index += 1) {
    text += String.fromCharCode(view.getUint8(offset + index))
  }
  return text
}

/** The date in a TIFF header's EXIF tags, preferring when the photo was taken. */
function exifDate(view: DataView, tiff: number): string | undefined {
  const byteOrder = view.getUint16(tiff)
  const little = byteOrder === 0x4949
  if (!little && byteOrder !== 0x4d4d) {
    return undefined
  }
  const u16 = (offset: number) => view.getUint16(offset, little)
  const u32 = (offset: number) => view.getUint32(offset, little)
  if (u16(tiff + 2) !== 42) {
    return undefined
  }

  const tags = new Map<number, number>()
  const readDirectory = (directory: number) => {
    const count = u16(directory)
    for (let index = 0; index < count; index += 1) {
      const entry = directory + 2 + index * 12
      tags.set(u16(entry), entry)
    }
  }
  readDirectory(tiff + u32(tiff + 4))
  const exifPointer = tags.get(0x8769)
  if (exifPointer !== undefined) {
    readDirectory(tiff + u32(exifPointer + 8))
  }

  // DateTimeOriginal, then DateTimeDigitized, then DateTime.
  for (const tag of [0x9003, 0x9004, 0x0132]) {
    const entry = tags.get(tag)
    if (entry === undefined || u16(entry + 2) !== 2) {
      continue
    }
    const length = u32(entry + 4)
    const offset = length <= 4 ? entry + 8 : tiff + u32(entry + 8)
    const match = /^(\d{4}):(\d{2}):(\d{2})/.exec(ascii(view, offset, Math.min(length, 20)))
    const date = match && isoDate(Number(match[1]), Number(match[2]), Number(match[3]))
    if (date) {
      return date
    }
  }
  return undefined
}

/** The date a JPEG photo was taken, from its EXIF data, as yyyy-mm-dd. */
export function readPhotoDate(buffer: ArrayBuffer): string | undefined {
  try {
    const view = new DataView(buffer)
    if (view.getUint16(0) !== 0xffd8) {
      return undefined
    }
    let offset = 2
    while (offset + 4 <= view.byteLength) {
      const marker = view.getUint16(offset)
      // Stop at anything that is not a marker, or at the start of the image data.
      if ((marker & 0xff00) !== 0xff00 || marker === 0xffda) {
        return undefined
      }
      if (marker === 0xffe1 && ascii(view, offset + 4, 6) === 'Exif\0\0') {
        return exifDate(view, offset + 10)
      }
      offset += 2 + view.getUint16(offset + 2)
    }
  } catch {
    // A truncated or malformed file has no readable date.
  }
  return undefined
}

function latin1(bytes: Uint8Array): string {
  let text = ''
  for (let start = 0; start < bytes.length; start += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(start, start + 0x8000))
  }
  return text
}

/** Most text read out of one PDF, so a small file that inflates hugely cannot exhaust memory. */
const MAX_PDF_TEXT_BYTES = 20 * 1024 * 1024

async function inflate(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data)
      controller.close()
    },
  })
  const reader = source
    .pipeThrough(new DecompressionStream('deflate') as unknown as TransformStream<Uint8Array, Uint8Array>)
    .getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      chunks.push(read.value)
      total += read.value.length
      if (total >= limit) {
        await reader.cancel()
        break
      }
    }
  } catch {
    // Bytes left over after the compressed data (such as a line break) end the stream early.
  }
  const output = new Uint8Array(Math.min(total, limit))
  let offset = 0
  for (const chunk of chunks) {
    const part = chunk.subarray(0, output.length - offset)
    output.set(part, offset)
    offset += part.length
  }
  return output
}

const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }

function decodePdfString(value: string): string {
  return value.replace(/\\(\r?\n|[0-7]{1,3}|[\s\S])/g, (_, escaped: string) => {
    if (escaped.startsWith('\n') || escaped.startsWith('\r')) {
      return ''
    }
    if (/^[0-7]+$/.test(escaped)) {
      return String.fromCharCode(parseInt(escaped, 8))
    }
    return escapes[escaped] ?? escaped
  })
}

const lineOperators = new Set(['T*', 'Td', 'TD', 'Tm', 'ET'])
const numberToken = /-?\d*\.?\d+/y
const operatorToken = /[A-Za-z'"*]+/y

/**
 * The text shown by a PDF content stream, with a line break for each new line
 * of text. A single pass scanner rather than a regular expression keeps the
 * time linear on untrusted files.
 */
function contentText(content: string): string {
  let text = ''
  let shown: string | undefined
  let array: string | undefined
  const newLine = () => {
    if (text && !text.endsWith('\n')) {
      text += '\n'
    }
  }
  let index = 0
  while (index < content.length) {
    const character = content[index]
    if (character === '(') {
      // A literal string: balanced parentheses nest, a backslash escapes the next character.
      let depth = 1
      let cursor = index + 1
      for (; cursor < content.length; cursor += 1) {
        const next = content[cursor]
        if (next === '\\') {
          cursor += 1
        } else if (next === '(') {
          depth += 1
        } else if (next === ')' && --depth === 0) {
          break
        }
      }
      const value = decodePdfString(content.slice(index + 1, cursor))
      if (array === undefined) {
        shown = value
      } else {
        array += value
      }
      index = cursor + 1
    } else if (character === '[') {
      array = ''
      index += 1
    } else if (character === ']') {
      shown = array
      array = undefined
      index += 1
    } else if (array !== undefined && /[-\d.]/.test(character)) {
      numberToken.lastIndex = index
      const number = numberToken.exec(content)
      // Large negative adjustments between the parts of a TJ array are word spaces.
      if (number && Number(number[0]) <= -200) {
        array += ' '
      }
      index = number ? numberToken.lastIndex : index + 1
    } else if (/[A-Za-z'"*]/.test(character)) {
      operatorToken.lastIndex = index
      const operator = (operatorToken.exec(content) as RegExpExecArray)[0]
      if (operator === "'" || operator === '"') {
        newLine()
      }
      if (['Tj', 'TJ', "'", '"'].includes(operator) && shown !== undefined) {
        text += shown
      } else if (lineOperators.has(operator)) {
        newLine()
      }
      shown = undefined
      index = operatorToken.lastIndex
    } else {
      index += 1
    }
  }
  return text
}

/** The streams in a PDF with the dictionary that describes each of them. */
function* pdfStreams(
  raw: string,
): Generator<{ dictionary: string; start: number; end: number; isImage: boolean }> {
  const streamStart = /\bstream\r?\n/g
  for (let match = streamStart.exec(raw); match; match = streamStart.exec(raw)) {
    const start = match.index + match[0].length
    const end = raw.indexOf('endstream', start)
    if (end < 0) {
      break
    }
    const header = raw.slice(Math.max(0, match.index - 1000), match.index)
    const dictionary = header.slice(header.lastIndexOf(' obj') + 1)
    streamStart.lastIndex = end
    yield {
      dictionary,
      start,
      end,
      isImage: /\/Subtype\s*\/Image(?=[\s\0/<>[\](){}%]|$)/.test(dictionary),
    }
  }
}

/**
 * Best-effort text from a PDF. Text drawn with standard fonts in plain or
 * deflate-compressed content streams can be read; scanned documents and
 * embedded fonts with custom encodings cannot.
 */
export async function readPdfText(bytes: Uint8Array): Promise<string> {
  const raw = latin1(bytes)
  const pages: string[] = []
  let budget = MAX_PDF_TEXT_BYTES
  for (const { dictionary, start, end, isImage } of pdfStreams(raw)) {
    if (budget <= 0) {
      break
    }
    if (isImage) {
      continue
    }
    let content: string
    if (dictionary.includes('/FlateDecode')) {
      if (typeof DecompressionStream === 'undefined') {
        continue
      }
      content = latin1(await inflate(bytes.subarray(start, end), budget))
    } else if (dictionary.includes('/Filter')) {
      continue
    } else {
      content = raw.slice(start, end)
    }
    budget -= content.length
    if (content.includes('BT')) {
      pages.push(contentText(content))
    }
  }
  return pages.join('\n')
}

/** Most pages of a scanned document that are read, to keep the wait reasonable. */
const MAX_SCANNED_PAGES = 5

/**
 * The page images of a scanned PDF. Only JPEG images are found, which is what
 * most scanners and phone apps write; fax-style and other encodings are not.
 */
export function pdfPageImages(bytes: Uint8Array<ArrayBuffer>): Blob[] {
  const images: Blob[] = []
  for (const { dictionary, start, end, isImage } of pdfStreams(latin1(bytes))) {
    if (
      isImage &&
      /\/Filter\s*(\[\s*)?\/DCTDecode/.test(dictionary) &&
      bytes[start] === 0xff &&
      bytes[start + 1] === 0xd8
    ) {
      images.push(new Blob([bytes.subarray(start, end)], { type: 'image/jpeg' }))
      if (images.length === MAX_SCANNED_PAGES) {
        break
      }
    }
  }
  return images
}

/** Reads the writing in an image. Gives no text when there is none it is sure of. */
export type TextRecogniser = (image: Blob) => Promise<string>

function hasExtension(name: string, extensions: string[]): boolean {
  const lower = name.toLowerCase()
  return extensions.some((extension) => lower.endsWith(extension))
}

/**
 * Reads what it can from a photo or document added to a claim: the text of
 * text files and PDFs, the writing in photos and scanned PDFs when there is a
 * recogniser, or the date a JPEG photo was taken. Files that cannot be read
 * give no details.
 */
export async function readClaimFile(
  file: File,
  policyNumbers: string[],
  recognise?: TextRecogniser,
  locale = 'en-GB',
): Promise<ClaimDetails> {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    return {}
  }
  let details: ClaimDetails = {}
  try {
    if (file.type === 'application/pdf' || hasExtension(file.name, ['.pdf'])) {
      const bytes = new Uint8Array(await file.arrayBuffer())
      let text = await readPdfText(bytes)
      if (recognise) {
        const pages: string[] = []
        for (const image of pdfPageImages(bytes)) {
          try {
            pages.push(await recognise(image))
          } catch {
            // Text already extracted from other pages is still useful.
          }
        }
        text = [text, ...pages].filter((page) => page.trim()).join('\n')
      }
      return extractClaimDetails(text, policyNumbers, locale)
    }
    const isJpeg = file.type === 'image/jpeg' || hasExtension(file.name, ['.jpg', '.jpeg'])
    if (isJpeg || file.type.startsWith('image/')) {
      const incidentDate = isJpeg ? readPhotoDate(await file.arrayBuffer()) : undefined
      details = incidentDate ? { incidentDate } : {}
      // A date written in the photo, as on a report, is better than the day it was photographed.
      return recognise
        ? { ...details, ...extractClaimDetails(await recognise(file), policyNumbers, locale) }
        : details
    }
    if (
      file.type.startsWith('text/') ||
      file.type === 'message/rfc822' ||
      hasExtension(file.name, ['.txt', '.csv', '.eml', '.md'])
    ) {
      return extractClaimDetails(await file.text(), policyNumbers, locale)
    }
  } catch {
    // An unreadable file is still attached; it just fills nothing more in.
  }
  return details
}
