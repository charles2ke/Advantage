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

/** Saves a picture of the whole page for the documentation. */
async function capture(page: Page, name: string) {
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: `docs/screenshots/${name}.png`, fullPage: true })
}

const policyPath = '/#/policies/ADV-AUTO-000001'

async function quoteHome(page: Page, excess: string) {
  await page.goto('/#/')
  await page.goto('/#/quote/home')
  await page.getByLabel('Full name').fill('Alex Turner')
  await page.getByLabel('Email address').fill('alex@example.com')
  await page.getByLabel('Date of birth').fill('1986-01-01')
  await page.getByLabel('Postcode').fill('M1 2AB')
  await page.getByRole('button', { name: 'Continue to cover' }).click()
  await page.getByLabel('Excess').selectOption(excess)
  await page.getByLabel('Property type').selectOption('terraced')
  for (const select of await page.getByRole('combobox').all()) {
    if (!(await select.inputValue())) await select.selectOption({ index: 1 })
  }
  await page.getByRole('button', { name: 'See my price' }).click()
  await expect(page.getByRole('heading', { name: 'Your quote is ready' })).toBeVisible()
}

test.describe('Looking after a policy', () => {
  test('a change is priced, confirmed and written on the schedule', async ({ page }) => {
    await buyMotorPolicy(page)
    await page.goto(`${policyPath}/change`)
    await page.getByRole('button', { name: 'Add or remove a named driver' }).click()
    await page.getByRole('button', { name: 'Add a named driver' }).click()
    await page.getByLabel('Name of named driver 1').fill('Jo Lee')
    await page.getByLabel('Birth date of named driver 1').fill('1999-05-05')
    await page.getByRole('button', { name: 'See what this costs' }).click()
    await expect(page.getByTestId('change-amount')).toContainText('more for the rest of your cover')
    await capture(page, '24-policy-change')
    await page.getByRole('button', { name: 'Confirm the change' }).click()
    await page.getByRole('button', { name: 'See the updated schedule' }).click()
    await expect(page.getByText('Jo Lee').first()).toBeVisible()
    await capture(page, '25-schedule-with-change')

    await page.goto('/#/payments')
    await expect(page.getByRole('row', { name: /change/i })).toContainText('Upcoming')
  })

  test('missed instalments raise an alert and can be paid', async ({ page }) => {
    // Bought 45 days ago, so that the second instalment was missed.
    await page.clock.install({ time: new Date('2026-03-01T10:00:00Z') })
    await quoteHome(page, '300')
    await expect(page.getByText(/save about £/).first()).toBeVisible()
    await expect(page.getByText(/Accidents at home are not covered/)).toBeVisible()
    await page.getByRole('radio', { name: /month/i }).check()
    await capture(page, '26-bundle-and-gaps')
    await page.getByRole('button', { name: 'Buy this policy' }).click()
    await page.clock.setSystemTime(new Date('2026-04-15T10:00:00Z'))
    await page.reload()
    await page.goto('/#/alerts')
    await expect(page.getByRole('heading', { name: /missed/i })).toBeVisible()
    await capture(page, '27-alerts')
    await page.goto('/#/payments')
    await expect(page.getByText('Missed', { exact: true })).toBeVisible()
    await capture(page, '28-payments')
    await page.getByRole('button', { name: /^Pay / }).click()
    await expect(page.getByText('Missed', { exact: true })).toBeHidden()
  })

  test('proof of insurance is shared as a picture', async ({ page }) => {
    await buyMotorPolicy(page)
    await page.goto(`${policyPath}/proof`)
    await capture(page, '29-proof-of-insurance')
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download picture' }).click()
    const file = await (await download).createReadStream()
    const start = (await file.take(1).toArray())[0] as Buffer
    expect(start.subarray(1, 4).toString()).toBe('PNG')
  })

  test('quotes are compared side by side', async ({ page }) => {
    await quoteHome(page, '300')
    await quoteHome(page, '600')
    await page.goto('/#/policies')
    await page.getByRole('button', { name: 'Compare quotes' }).click()
    await expect(page.getByRole('row', { name: /^Excess/ })).toContainText('£300')
    await expect(page.getByRole('row', { name: /^Excess/ })).toContainText('£600')
    await capture(page, '30-compare-quotes')
  })

  test('the assistant prepares a claim', async ({ page }) => {
    await buyMotorPolicy(page)
    await page.goto('/#/assistant')
    await page.getByRole('button', { name: 'Make a claim' }).click()
    for (const answer of ['today', 'Hit from behind while waiting at the lights.', '650']) {
      await page.getByLabel('Your message').fill(answer)
      await page.getByRole('button', { name: 'Send' }).click()
    }
    await capture(page, '31-assistant')
    await page.getByRole('log').getByRole('button').click()
    await expect(page.getByLabel('Amount claimed')).toHaveValue('650')
    await page.getByRole('button', { name: 'Submit claim' }).click()
    await expect(page.getByText(/CLM-000001 submitted/)).toBeVisible()
  })

  test('the new pages fit a phone screen', async ({ page }) => {
    await buyMotorPolicy(page)
    await quoteHome(page, '300')
    await quoteHome(page, '600')
    await page.setViewportSize({ width: 375, height: 812 })
    for (const path of [
      '/#/payments',
      '/#/alerts',
      '/#/compare',
      '/#/assistant',
      '/#/account',
      policyPath,
      `${policyPath}/change`,
      `${policyPath}/proof`,
    ]) {
      await page.goto(path)
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      )
      expect(overflow, `horizontal overflow on ${path}`).toBeLessThanOrEqual(0)
    }
  })
})

test.describe('With an API server', () => {
  const server = 'http://127.0.0.1:8788'
  const password = 'correct horse battery'

  async function openAccount(page: Page, button: 'Sign in online' | 'Register online', email: string) {
    await page.goto('/#/account')
    await page.getByRole('button', { name: button }).click()
    await page.getByLabel('Server address').fill(server)
    await page.getByLabel('Online email').fill(email)
    await page.getByLabel('Online password').fill(password)
  }

  async function register(page: Page, email: string) {
    await openAccount(page, 'Register online', email)
    await page.getByLabel('Name', { exact: true }).fill('Alex Turner')
    await page.getByRole('button', { name: 'Create online account' }).click()
    await expect(page.getByText(`Signed in as ${email}`)).toBeVisible()
  }

  test('records and files follow the customer, and nobody else sees them', async ({
    page,
    browser,
  }) => {
    const run = `${Date.now()}-${test.info().retry}`
    const violations: string[] = []
    page.on('console', (message) => {
      if (/Content Security Policy|CORS/i.test(message.text())) violations.push(message.text())
    })
    await register(page, `ana-${run}@example.com`)
    await expect(page.getByRole('link', { name: 'Admin' })).toBeHidden()
    await capture(page, '32-online-account')
    await buyMotorPolicy(page)

    await page.goto('/#/claims')
    const image = await photographReport(page, ['Rear bumper'], 'png')
    // The server numbers policies across all of its customers.
    await page.getByLabel('Policy', { exact: true }).selectOption({ index: 1 })
    await page.getByLabel('Date of the incident').fill(new Date().toISOString().slice(0, 10))
    await page.getByLabel('What happened?').fill('The rear bumper was hit in a car park.')
    await page.getByLabel('Amount claimed').fill('480')
    await page.getByLabel(/Photos and documents/).setInputFiles({
      name: 'bumper.png',
      mimeType: 'image/png',
      buffer: image,
    })
    await page.getByRole('button', { name: 'Submit claim' }).click()
    await expect(page.getByText(/CLM-\d+ submitted/)).toBeVisible()
    await page.waitForLoadState('networkidle')
    expect(violations).toEqual([])

    // Nothing of it stays in this browser, whose own records are untouched.
    await page.goto('/#/account')
    await page.getByRole('button', { name: 'Sign out' }).click()
    await page.goto('/#/policies')
    await expect(page.getByText(/ADV-AUTO-/)).toHaveCount(0)

    // Another device of the same customer.
    const device = await browser.newContext()
    const phone = await device.newPage()
    await openAccount(phone, 'Sign in online', `ana-${run}@example.com`)
    await phone.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(phone.getByText('Signed in as')).toBeVisible()
    await phone.goto('/#/claims')
    await phone.getByRole('button', { name: 'View bumper.png' }).click()
    await expect(phone.getByRole('img', { name: 'Preview of bumper.png' })).toBeVisible()
    await device.close()

    // Another customer.
    const other = await browser.newContext()
    const stranger = await other.newPage()
    await register(stranger, `ben-${run}@example.com`)
    await stranger.goto('/#/policies')
    await expect(stranger.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(stranger.getByText(/ADV-AUTO-/)).toHaveCount(0)
    await other.close()
  })
})

test.describe('Without a connection', () => {
  test.use({ serviceWorkers: 'allow' })

  test('the installed site opens and shows the policy', async ({ page, context }) => {
    await buyMotorPolicy(page)
    const manifest = await page.evaluate(async () => {
      const link = document.querySelector<HTMLLinkElement>('link[rel=manifest]')!
      return (await (await fetch(link.href)).json()) as { icons: { src: string }[] }
    })
    for (const { src } of manifest.icons) {
      expect((await page.request.get(`/${src}`)).ok()).toBe(true)
    }
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready
    })
    await context.setOffline(true)
    await page.goto(policyPath)
    await page.reload()
    await expect(page.getByText('ADV-AUTO-000001').first()).toBeVisible()
    await expect(page.getByText('Alex Turner').first()).toBeVisible()
  })
})
