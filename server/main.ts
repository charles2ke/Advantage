import { resolve } from 'node:path'
import { createApiServer, MIN_API_TOKEN_LENGTH } from './app'
import { fileEvidenceStore } from './evidence'
import { webhookMailer } from './mail'
import { fileStore } from './store'

const REMINDER_INTERVAL_MS = 15 * 60_000

/**
 * Starts the Advantage API. Configuration comes from the environment:
 *
 * - ADVANTAGE_API_TOKEN       required, at least 32 characters
 * - ADVANTAGE_DATA_FILE       where the data is kept (default data/advantage.json)
 * - ADVANTAGE_EVIDENCE_DIR    where claim photos and documents are kept (default data/evidence)
 * - ADVANTAGE_REGISTRATION    set to off to stop customers creating accounts
 * - ADVANTAGE_MAIL_WEBHOOK    address each reminder email is posted to as JSON; no emails without it
 * - ADVANTAGE_MAIL_TOKEN      secret sent to that address in the Authorization header
 * - ADVANTAGE_ALLOWED_ORIGINS comma separated browser origins allowed to call the API
 * - ADVANTAGE_TRUST_PROXY     set to 1 behind one reverse proxy that appends to X-Forwarded-For
 * - HOST, PORT                address to listen on (default 127.0.0.1:8787)
 */
async function main(): Promise<void> {
  const apiToken = process.env.ADVANTAGE_API_TOKEN ?? ''
  if (apiToken.length < MIN_API_TOKEN_LENGTH) {
    console.error(
      `Set ADVANTAGE_API_TOKEN to a random secret of at least ${MIN_API_TOKEN_LENGTH} characters, ` +
        'for example with: openssl rand -hex 32',
    )
    process.exit(1)
  }
  const dataFile = resolve(process.env.ADVANTAGE_DATA_FILE ?? 'data/advantage.json')
  const evidenceDirectory = resolve(process.env.ADVANTAGE_EVIDENCE_DIR ?? 'data/evidence')
  const webhook = process.env.ADVANTAGE_MAIL_WEBHOOK
  const host = process.env.HOST ?? '127.0.0.1'
  const port = Number(process.env.PORT ?? 8787)

  const { server, settled, sendReminders } = await createApiServer({
    store: fileStore(dataFile),
    evidence: fileEvidenceStore(evidenceDirectory),
    mailer: webhook ? webhookMailer(webhook, process.env.ADVANTAGE_MAIL_TOKEN) : undefined,
    allowRegistration: process.env.ADVANTAGE_REGISTRATION !== 'off',
    apiToken,
    allowedOrigins: (process.env.ADVANTAGE_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    trustProxy: process.env.ADVANTAGE_TRUST_PROXY === '1',
  })

  server.listen(port, host, () => {
    console.log(`Advantage API listening on http://${host}:${port} (data in ${dataFile})`)
  })

  const remind = () =>
    void sendReminders().catch((error: unknown) => console.error('Could not send reminders', error))
  remind()
  const reminders = setInterval(remind, REMINDER_INTERVAL_MS)

  const shutdown = () => {
    clearInterval(reminders)
    // Stop taking requests, then let the changes already started finish saving.
    server.close(() => {
      void settled().finally(() => process.exit(0))
    })
    server.closeIdleConnections()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
