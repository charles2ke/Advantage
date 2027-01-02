import { deflateSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  extractClaimDetails,
  findDate,
  pdfPageImages,
  readClaimFile,
  readPdfText,
  readPhotoDate,
} from '../src/domain/claimEvidence'

const policies = ['ADV-AUTO-000001', 'ADV-HOME-000002']

function bytes(text: string): number[] {
  return Array.from(text, (character) => character.charCodeAt(0))
}

/** A minimal JPEG whose EXIF data says when the photo was taken. */
function jpegWithExif(dateTime: string, littleEndian = false): Uint8Array {
  const u16 = (value: number) =>
    littleEndian ? [value & 0xff, value >> 8] : [value >> 8, value & 0xff]
  const u32 = (value: number) =>
    littleEndian
      ? [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, value >>> 24]
      : [value >>> 24, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]
  const tiff = [
    ...bytes(littleEndian ? 'II' : 'MM'),
    ...u16(42),
    ...u32(8),
    // IFD0: one entry pointing to the EXIF IFD at offset 26.
    ...u16(1),
    ...u16(0x8769),
    ...u16(4),
    ...u32(1),
    ...u32(26),
    ...u32(0),
    // EXIF IFD: DateTimeOriginal, stored at offset 44.
    ...u16(1),
    ...u16(0x9003),
    ...u16(2),
    ...u32(20),
    ...u32(44),
    ...u32(0),
    ...bytes(`${dateTime}\0`),
  ]
  const app1 = [0xff, 0xe1, ...[(tiff.length + 8) >> 8, (tiff.length + 8) & 0xff], ...bytes('Exif\0\0'), ...tiff]
  return new Uint8Array([0xff, 0xd8, ...app1, 0xff, 0xd9])
}

function pdf(content: string, compress: boolean): Uint8Array {
  const stream = compress ? deflateSync(Buffer.from(content, 'latin1')) : Buffer.from(content, 'latin1')
  return new Uint8Array(
    Buffer.concat([
      Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'latin1'),
      Buffer.from(
        `4 0 obj\n<< /Length ${stream.length}${compress ? ' /Filter /FlateDecode' : ''} >>\nstream\n`,
        'latin1',
      ),
      stream,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]),
  )
}

const invoiceContent = [
  'BT /F1 12 Tf 72 720 Td (Repair invoice) Tj',
  '0 -16 Td (Policy number: ADV-AUTO-000001) Tj',
  '0 -16 Td [(Date of incident: 14 March 2026)] TJ',
  "0 -16 Td (Description: Rear bumper replaced after a collision \\(no injuries\\).) Tj",
  '0 -16 Td [(Total:) -250 (\\2431,250.00)] TJ ET',
].join('\n')

describe('findDate', () => {
  it('reads the date formats people write', () => {
    expect(findDate('on 2026-05-20')).toBe('2026-05-20')
    expect(findDate('on 20/05/2026')).toBe('2026-05-20')
    expect(findDate('on 20.5.2026')).toBe('2026-05-20')
    expect(findDate('on 20th May 2026')).toBe('2026-05-20')
    expect(findDate('on Sept 3, 2026')).toBe('2026-09-03')
  })

  it('reads month-first numeric dates in the US locale', () => {
    expect(findDate('on 05/20/2026', 'en-US')).toBe('2026-05-20')
    expect(findDate('on 5-20-2026', 'en-US')).toBe('2026-05-20')
  })

  it('keeps ambiguous numeric dates locale-specific while year-first dates remain identical', () => {
    expect(findDate('on 03/04/2026', 'en-US')).toBe('2026-03-04')
    expect(findDate('on 03/04/2026', 'en-GB')).toBe('2026-04-03')
    expect(findDate('on 2026-03-04', 'en-US')).toBe('2026-03-04')
    expect(findDate('on 2026-03-04', 'en-GB')).toBe('2026-03-04')
  })

  it('takes the first date in the text and ignores impossible ones', () => {
    expect(findDate('31/02/2026, then 2 March 2026 and 2026-04-01')).toBe('2026-03-02')
    expect(findDate('no dates here')).toBeUndefined()
  })
})

describe('extractClaimDetails', () => {
  it('uses the locale for labelled and unlabelled dates, defaulting to day-first', () => {
    for (const text of ['Date of incident: 03/04/2026', 'The incident was on 03/04/2026']) {
      expect(extractClaimDetails(text, policies, 'en-US').incidentDate).toBe('2026-03-04')
      expect(extractClaimDetails(text, policies, 'en-GB').incidentDate).toBe('2026-04-03')
      expect(extractClaimDetails(text, policies).incidentDate).toBe('2026-04-03')
    }
  })

  it('reads labelled fields from a document', () => {
    const text = [
      'Policy: adv-auto-000001',
      'Date of incident: 20/05/2026',
      'Description: Rear ended at a set of traffic lights on the ring road.',
      'Subtotal: £1,000.00',
      'Total: £1,200.00',
      'Invoice date: 01/06/2026',
    ].join('\n')

    expect(extractClaimDetails(text, policies)).toEqual({
      policyNumber: 'ADV-AUTO-000001',
      incidentDate: '2026-05-20',
      description: 'Rear ended at a set of traffic lights on the ring road.',
      amountClaimed: 1200,
    })
  })

  it('prefers the amount claimed over a total', () => {
    const text = 'Total: £900\nAmount claimed: 750.50'
    expect(extractClaimDetails(text, policies).amountClaimed).toBe(750.5)
  })

  it('reads labelled amounts without scanning whitespace repeatedly', () => {
    for (const value of ['£1,250.50', 'GBP 1,250.50', '1,250.50']) {
      expect(extractClaimDetails(`Amount: ${value}`, policies).amountClaimed).toBe(1250.5)
    }
    const started = performance.now()
    expect(extractClaimDetails(`Amount: x${' '.repeat(200_000)}y`, policies).amountClaimed).toBeUndefined()
    expect(extractClaimDetails(`Amount: 1${'.'.repeat(200_000)}2`, policies).amountClaimed).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('reads localized labelled and currency-prefixed amounts without accepting partial numbers', () => {
    for (const [locale, amount] of [
      ['de-DE', '1.234,56'],
      ['fr-FR', '1\u00a0234,56'],
      ['fr-FR', '1\u202f234,56'],
      ['fr-FR', '1 234,56'],
    ]) {
      expect(extractClaimDetails(`Total: ${amount}`, policies, locale).amountClaimed).toBe(1234.56)
      expect(extractClaimDetails(`Repair costs £${amount}`, policies, locale).amountClaimed).toBe(1234.56)
    }
    for (const [locale, amount] of [
      ['de-DE', '1,234.56'],
      ['de-DE', '12.34'],
      ['fr-FR', '1.234,56'],
      ['fr-FR', '1 23,45'],
      ['fr-FR', '1\u2009234,56'],
      ['en-GB', '1.234,56'],
      ['en-GB', "1'234"],
      ['en-GB', '1e3'],
      ['en-GB', '2026-05-20'],
      ['en-GB', '123-456'],
      ['en-GB', '123abc'],
      ['es-ES', '1.234,56'],
    ]) {
      expect(extractClaimDetails(`Total: £${amount}`, policies, locale).amountClaimed).toBeUndefined()
      expect(extractClaimDetails(`Repair costs £${amount}`, policies, locale).amountClaimed).toBeUndefined()
    }
    expect(extractClaimDetails('Total: GBP 1.234,56', policies, 'de-DE').amountClaimed).toBe(1234.56)
    expect(extractClaimDetails('Repair costs GBP 1\u00a0234,56', policies, 'fr-FR').amountClaimed).toBe(1234.56)
    expect(extractClaimDetails('Repair costs £2,350.', policies).amountClaimed).toBe(2350)
    for (const text of [
      'Total: -1,250.50',
      'Total: (£1,250)',
      'Refund: -£100',
      'Total: − EUR 1.234,56',
    ]) {
      expect(extractClaimDetails(text, policies, text.includes('EUR') ? 'de-DE' : 'en-GB').amountClaimed).toBeUndefined()
    }
  })

  it('does not autofill explicitly foreign or foreign-context amounts as pounds', () => {
    for (const text of [
      'Total: €1.234,56',
      'Total: EUR 1.234,56',
      'Total: 1.234,56 €',
      'Total: 1.234,56 EUR',
      'Repair costs €1.234,56',
      'Repair costs EUR 1.234,56',
      'Currency: EUR\nTotal: 1.234,56',
      'Total: $1.234,56',
      'Repair costs £1.234,56 EUR',
      'Total: EUR GBP 1.234,56',
      'Total: 1.234,56 GBP EUR',
    ]) {
      expect(extractClaimDetails(text, policies, 'de-DE').amountClaimed).toBeUndefined()
    }
    expect(extractClaimDetails('Currency: EUR\nTotal: GBP 1.234,56', policies, 'de-DE').amountClaimed).toBe(1234.56)
    expect(extractClaimDetails('Total: 1.234,56 GBP', policies, 'de-DE').amountClaimed).toBe(1234.56)
  })

  it('falls back to the first date, the largest sum and the first sentence', () => {
    const text = [
      'Hi, a pipe burst in the kitchen on 3 April 2026 and flooded the floor.',
      'The plumber charged £180 and the new flooring is £2,350.',
    ].join('\n')

    expect(extractClaimDetails(text, policies)).toEqual({
      incidentDate: '2026-04-03',
      description: 'Hi, a pipe burst in the kitchen on 3 April 2026 and flooded the floor.',
      amountClaimed: 2350,
    })
  })

  it('ignores policy numbers the customer does not hold', () => {
    expect(extractClaimDetails('Policy ADV-LIFE-000009', policies).policyNumber).toBeUndefined()
  })

  it('reads long lines in linear time', () => {
    const started = performance.now()
    extractClaimDetails(`a: x${' '.repeat(200_000)}y`, policies)
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('finds nothing in unrelated text', () => {
    expect(extractClaimDetails('hello', policies)).toEqual({})
  })
})

describe('readPhotoDate', () => {
  it('reads when the photo was taken in either byte order', () => {
    expect(readPhotoDate(jpegWithExif('2026:05:20 14:32:00').buffer as ArrayBuffer)).toBe(
      '2026-05-20',
    )
    expect(readPhotoDate(jpegWithExif('2025:12:01 08:00:00', true).buffer as ArrayBuffer)).toBe(
      '2025-12-01',
    )
  })

  it('gives no date for photos without one or files that are not JPEGs', () => {
    expect(readPhotoDate(jpegWithExif('0000:00:00 00:00:00').buffer as ArrayBuffer)).toBeUndefined()
    expect(readPhotoDate(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer)).toBeUndefined()
    expect(readPhotoDate(new Uint8Array(bytes('not a photo')).buffer)).toBeUndefined()
    expect(readPhotoDate(jpegWithExif('2026:05:20 14:32:00').slice(0, 30).buffer)).toBeUndefined()
  })
})

describe('readPdfText', () => {
  it('reads text from plain and compressed PDFs', async () => {
    for (const compress of [false, true]) {
      const text = await readPdfText(pdf(invoiceContent, compress))
      expect(text).toContain('Policy number: ADV-AUTO-000001')
      expect(text).toContain('Description: Rear bumper replaced after a collision (no injuries).')
      expect(text).toContain('Total: £1,250.00')
    }
  })

  it('skips compressed image streams before reading document text', async () => {
    const image = deflateSync(Buffer.alloc(21 * 1024 * 1024))
    const document = new Uint8Array(Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Subtype/Image /Filter /FlateDecode /Length ${image.length} >>\nstream\n`),
      image,
      Buffer.from('\nendstream\nendobj\n2 0 obj\n<< /Length 30 >>\nstream\nBT (Total: 1250) Tj ET\nendstream\nendobj\n%%EOF'),
    ]))

    expect(await readPdfText(document)).toContain('Total: 1250')
  })

  it('does not mistake similarly named stream subtypes for images', async () => {
    const document = new Uint8Array(Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Subtype /ImageOther >>\nstream\nBT (Total: 1250) Tj ET\nendstream\nendobj\n%%EOF',
    ))
    expect(await readPdfText(document)).toContain('Total: 1250')
  })
})

describe('readPdfText with hostile files', () => {
  it('does not hang on unterminated text arrays', async () => {
    const started = performance.now()
    await readPdfText(pdf(`BT [ ${'()'.repeat(5000)} ] 0 d ${'('.repeat(20_000)}`, false))
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('stops reading a stream that inflates to a huge size', async () => {
    const content = `BT (${'A'.repeat(30 * 1024 * 1024)}) Tj ET`
    const text = await readPdfText(pdf(content, true))
    expect(text.length).toBeLessThanOrEqual(20 * 1024 * 1024)
  })
})

describe('readClaimFile', () => {
  it('reads localized amounts in text files, PDFs and OCR', async () => {
    for (const [locale, amount] of [['de-DE', '1.234,56'], ['fr-FR', '1\u00a0234,56']]) {
      for (const text of [`Total: ${amount}`, `Repair costs GBP ${amount}`]) {
        const note = new File([text], 'note.txt', { type: 'text/plain' })
        const document = new File([pdf(`BT (${text}) Tj ET`, true)], 'report.pdf', { type: 'application/pdf' })
        const photo = new File([new Uint8Array([1, 2, 3])], 'report.png', { type: 'image/png' })
        for (const file of [note, document]) {
          expect((await readClaimFile(file, policies, undefined, locale)).amountClaimed).toBe(1234.56)
        }
        expect((await readClaimFile(photo, policies, async () => text, locale)).amountClaimed).toBe(1234.56)
      }
    }
  })

  it('does not autofill euro amounts from text, PDFs or OCR', async () => {
    for (const [locale, amount] of [['de-DE', '1.234,56'], ['fr-FR', '1\u00a0234,56']]) {
      for (const text of [`Total: EUR ${amount}`, `Repair costs EUR ${amount}`, `Total: ${amount} EUR`]) {
        const note = new File([text], 'note.txt', { type: 'text/plain' })
        const document = new File([pdf(`BT (${text}) Tj ET`, true)], 'report.pdf', { type: 'application/pdf' })
        const photo = new File([new Uint8Array([1, 2, 3])], 'report.png', { type: 'image/png' })
        expect((await readClaimFile(note, policies, undefined, locale)).amountClaimed).toBeUndefined()
        expect((await readClaimFile(document, policies, undefined, locale)).amountClaimed).toBeUndefined()
        expect((await readClaimFile(photo, policies, async () => text, locale)).amountClaimed).toBeUndefined()
      }
    }
  })

  it('passes the locale through text, PDF and recognised image files', async () => {
    const text = 'Date of incident: 03/04/2026'
    const note = new File([text], 'note.txt', { type: 'text/plain' })
    const document = new File([pdf(`BT (${text}) Tj ET`, false)], 'report.pdf', { type: 'application/pdf' })
    const photo = new File([jpegWithExif('2026:05:20 14:32:00')], 'report.jpg', { type: 'image/jpeg' })
    for (const file of [note, document]) {
      expect((await readClaimFile(file, policies, undefined, 'en-US')).incidentDate).toBe('2026-03-04')
      expect((await readClaimFile(file, policies)).incidentDate).toBe('2026-04-03')
    }
    expect((await readClaimFile(photo, policies, async () => text, 'en-US')).incidentDate).toBe('2026-03-04')
    expect((await readClaimFile(photo, policies, async () => text)).incidentDate).toBe('2026-04-03')
  })

  it('fills in the claim from a PDF invoice', async () => {
    const file = new File([pdf(invoiceContent, true)], 'invoice.pdf', { type: 'application/pdf' })

    expect(await readClaimFile(file, policies)).toEqual({
      policyNumber: 'ADV-AUTO-000001',
      incidentDate: '2026-03-14',
      description: 'Rear bumper replaced after a collision (no injuries).',
      amountClaimed: 1250,
    })
  })

  it('takes the incident date from a photo', async () => {
    const file = new File([jpegWithExif('2026:05:20 14:32:00')], 'damage.jpg', {
      type: 'image/jpeg',
    })

    expect(await readClaimFile(file, policies)).toEqual({ incidentDate: '2026-05-20' })
  })

  it('reads text files and finds nothing in other files', async () => {
    const note = new File(['Amount: 300'], 'notes.txt', { type: 'text/plain' })
    const image = new File([new Uint8Array([1, 2, 3])], 'damage.png', { type: 'image/png' })

    expect(await readClaimFile(note, policies)).toEqual({ amountClaimed: 300 })
    expect(await readClaimFile(image, policies)).toEqual({})
  })

  it('reads files containing more amounts than the argument limit', async () => {
    const text = `Policy: ADV-AUTO-000001\nDate: 20/05/2026\n${'£1 '.repeat(200_000)}£9,999`
    const file = new File([text], 'amounts.txt', { type: 'text/plain' })

    expect(await readClaimFile(file, policies)).toMatchObject({
      policyNumber: 'ADV-AUTO-000001',
      incidentDate: '2026-05-20',
      amountClaimed: 9999,
    })
  })

  it('reads the writing in a photo, falling back to the day it was taken', async () => {
    const photo = new File([jpegWithExif('2026:05:20 14:32:00')], 'report.jpg', { type: 'image/jpeg' })
    const report = async () => 'Date of incident: 14/05/2026\nTotal: £320.50'

    expect(await readClaimFile(photo, policies, report)).toEqual({
      incidentDate: '2026-05-14',
      amountClaimed: 320.5,
    })
    expect(await readClaimFile(photo, policies, async () => '')).toEqual({ incidentDate: '2026-05-20' })
    // A recogniser that fails must not lose what was already read.
    const failing = () => Promise.reject(new Error('No recogniser'))
    expect(await readClaimFile(photo, policies, failing)).toEqual({ incidentDate: '2026-05-20' })
  })

  it('combines selectable text with OCR from scanned pages in the same PDF', async () => {
    const scan = (content: string) =>
      new Uint8Array(
        Buffer.concat([
          Buffer.from('%PDF-1.4\n1 0 obj\n<< /Subtype /Image /Filter [ /DCTDecode ] >>\nstream\n'),
          Buffer.from(jpegWithExif('2026:05:20 14:32:00')),
          Buffer.from(`\nendstream\nendobj\n2 0 obj\n<< /Length 9 >>\nstream\n${content}\nendstream\nendobj`),
        ]),
      )
    expect(pdfPageImages(scan('q Q'))).toHaveLength(1)
    const recognise = vi.fn(async () => 'Date of incident: 20/05/2026\nAmount claimed: £480')
    const file = new File(
      [scan('BT (Policy number: ADV-AUTO-000001) Tj ET')],
      'mixed-scan.pdf',
      { type: 'application/pdf' },
    )

    expect(await readClaimFile(file, policies, recognise)).toEqual({
      policyNumber: 'ADV-AUTO-000001',
      incidentDate: '2026-05-20',
      amountClaimed: 480,
    })
    expect(recognise).toHaveBeenCalledOnce()
    await expect(readClaimFile(file, policies, async () => Promise.reject(new Error('OCR failed'))))
      .resolves.toEqual({ policyNumber: 'ADV-AUTO-000001' })

    for (const [locale, text] of [
      ['de-DE', 'Total: 1.234,56'],
      ['fr-FR', 'Repair costs GBP 1\u202f234,56'],
    ]) {
      expect((await readClaimFile(file, policies, async () => text, locale)).amountClaimed).toBe(1234.56)
    }

    const textOnlyRecogniser = vi.fn(async () => 'Amount claimed: £999')
    const textOnly = new File([pdf('BT (Total: 99) Tj ET', false)], 'text.pdf', {
      type: 'application/pdf',
    })
    expect(await readClaimFile(textOnly, policies, textOnlyRecogniser)).toEqual({
      amountClaimed: 99,
    })
    expect(textOnlyRecogniser).not.toHaveBeenCalled()
  })
})
