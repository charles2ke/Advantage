import { expect, test, type Page } from '@playwright/test'
import { buyMotorPolicy } from './helpers'

/** A photograph of a printed report, drawn by the browser itself. */
async function photographReport(page: Page, lines: string[], type: 'png' | 'jpeg') {
  const paper = await page.context().newPage()
  await paper.setViewportSize({ width: 900, height: 400 })
  await paper.setContent(
    `<body style="margin:40px;background:#fff;color:#000;font:28px/1.7 sans-serif">${lines
      .map((line) => `<div>${line}</div>`)
      .join('')}</body>`,
  )
  const image = await paper.screenshot({ type })
  await paper.close()
  return image
}

/** The smallest PDF that holds one scanned page and no text. */
function scannedPdf(jpeg: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(
      `%PDF-1.4\n1 0 obj\n<< /Type /XObject /Subtype /Image /Width 900 /Height 400 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
    ),
    jpeg,
    Buffer.from('\nendstream\nendobj\n%%EOF'),
  ])
}

test.describe('Claim evidence', () => {
  test('writing in a photo is read, and the photo survives a reload', async ({ page }) => {
    const violations: string[] = []
    page.on('console', (message) => {
      if (/Content Security Policy/i.test(message.text())) violations.push(message.text())
    })
    await buyMotorPolicy(page)
    const today = new Date().toISOString().slice(0, 10)
    const image = await photographReport(
      page,
      ['Policy number: ADV-AUTO-000001', `Date of incident: ${today}`, 'Total: 480.50'],
      'png',
    )
    await page.goto('/#/claims')
    await page.getByLabel('What happened?').fill('The rear bumper was hit in a car park.')
    await page.getByLabel(/Photos and documents/).setInputFiles({
      name: 'report.png',
      mimeType: 'image/png',
      buffer: image,
    })
    await expect(page.getByLabel('Amount claimed')).toHaveValue('480.5', { timeout: 30_000 })
    await expect(page.getByLabel('Policy', { exact: true })).toHaveValue('ADV-AUTO-000001')
    await expect(page.getByLabel('Date of the incident')).toHaveValue(today)
    // What was typed is never replaced.
    await expect(page.getByLabel('What happened?')).toHaveValue(
      'The rear bumper was hit in a car park.',
    )
    await page.getByRole('button', { name: 'Submit claim' }).click()
    await expect(page.getByText(/CLM-000001 submitted/)).toBeVisible()

    await page.reload()
    await page.getByRole('button', { name: 'View report.png' }).click()
    const preview = page.getByRole('img', { name: 'Preview of report.png' })
    await expect(preview).toBeVisible()
    expect(await preview.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(900)
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download report.png' }).click()
    expect((await download).suggestedFilename()).toBe('report.png')
    await page.screenshot({ path: 'docs/screenshots/23-claim-evidence.png', fullPage: true })
    expect(violations).toEqual([])
  })

  test('a scanned PDF is read', async ({ page }) => {
    await buyMotorPolicy(page)
    const image = await photographReport(
      page,
      ['Description: Windscreen cracked by a stone on the motorway.', 'Amount due: 215.00'],
      'jpeg',
    )
    await page.goto('/#/claims')
    await page.getByLabel(/Photos and documents/).setInputFiles({
      name: 'scan.pdf',
      mimeType: 'application/pdf',
      buffer: scannedPdf(image),
    })
    await expect(page.getByLabel('Amount claimed')).toHaveValue('215', { timeout: 30_000 })
    await expect(page.getByLabel('What happened?')).toHaveValue(
      'Windscreen cracked by a stone on the motorway.',
    )
  })
})
