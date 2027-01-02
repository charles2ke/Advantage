import { expect, type Page } from '@playwright/test'

export async function buyMotorPolicy(page: Page) {
  await page.goto('/#/quote/auto')

  await page.getByLabel('Full name').fill('Alex Turner')
  await page.getByLabel('Email address').fill('alex@example.com')
  await page.getByLabel('Date of birth').fill('1986-01-01')
  await page.getByLabel('Postcode').fill('M1 2AB')
  await page.getByRole('button', { name: 'Continue to cover' }).click()

  await page.getByLabel('Vehicle value').fill('25000')
  await page.getByLabel('Excess').selectOption('1000')
  await page.getByLabel('How is the vehicle used?').selectOption('commuting')
  await page.getByLabel('Claims in the last 5 years').selectOption('none')
  await page.getByLabel('Overnight parking').selectOption('garage')
  await page.getByRole('checkbox', { name: /Breakdown assistance/ }).check()
  await page.getByRole('button', { name: 'See my price' }).click()

  await expect(page.getByRole('heading', { name: 'Your quote is ready' })).toBeVisible()
  await page.getByRole('button', { name: 'Buy this policy' }).click()
  await expect(page.getByText(/is now active/)).toBeVisible()
}
