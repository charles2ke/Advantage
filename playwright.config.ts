import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig, devices } from '@playwright/test'

/** The API server keeps the records of each run apart. */
const serverData = join(tmpdir(), `advantage-e2e-${Date.now()}`)

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [['html', { open: 'never' }], ['list']],
  outputDir: 'test-results',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'on-first-retry',
    // Tests that stand in for other services need their requests to come from the page itself.
    serviceWorkers: 'block',
    // Entrance animations are switched off so screenshots never catch a page part way in.
    contextOptions: { reducedMotion: 'reduce' },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      command: 'npm run build && npm run preview -- --host 127.0.0.1 --port 4173 --strictPort',
      url: 'http://127.0.0.1:4173',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      command: 'npm run build:server && npm run start:server',
      url: 'http://127.0.0.1:8788/api/health',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: {
        PORT: '8788',
        ADVANTAGE_API_TOKEN: randomBytes(32).toString('hex'),
        ADVANTAGE_REGISTRATION: 'on',
        ADVANTAGE_ALLOWED_ORIGINS: 'http://127.0.0.1:4173',
        ADVANTAGE_DATA_FILE: join(serverData, 'advantage.json'),
        ADVANTAGE_EVIDENCE_DIR: join(serverData, 'evidence'),
      },
    },
  ],
})
