import { resolve } from 'node:path'
import { createApiServer, MIN_API_TOKEN_LENGTH } from './app'
import { fileStore } from './store'

/**
 * Starts the Advantage API. Configuration comes from the environment:
 *
 * - ADVANTAGE_API_TOKEN       required, at least 32 characters
 * - ADVANTAGE_DATA_FILE       where the data is kept (default data/advantage.json)
 * - ADVANTAGE_ALLOWED_ORIGINS comma separated browser origins allowed to call the API
 * - ADVANTAGE_TRUST_PROXY     set to 1 behind one reverse proxy that appends to X-Forwarded-For
 * - HOST, PORT                address to listen on (default 127.0.0.1:8787)
 */
async function main(): Promise<void> {
  const apiToken = process.env.ADVANTAGE_API_TOKEN ?? ''
  if (apiToken.length < MIN_API_TOKEN_LENGTH) {
    console.error(JSON.stringify({
      level: 'error',
      event: 'configuration_error',
      message: `Set ADVANTAGE_API_TOKEN to a random secret of at least ${MIN_API_TOKEN_LENGTH} characters, for example with: openssl rand -hex 32`,
    }))
    process.exit(1)
  }
  const dataFile = resolve(process.env.ADVANTAGE_DATA_FILE ?? 'data/advantage.json')
  const host = process.env.HOST ?? '127.0.0.1'
  const port = Number(process.env.PORT ?? 8787)

  const { server, settled } = await createApiServer({
    store: fileStore(dataFile),
    apiToken,
    allowedOrigins: (process.env.ADVANTAGE_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    trustProxy: process.env.ADVANTAGE_TRUST_PROXY === '1',
  })

  server.listen(port, host, () => {
    console.log(JSON.stringify({ level: 'info', event: 'api_started', host, port }))
  })

  const shutdown = () => {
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
  console.error(
    JSON.stringify({
      level: 'error',
      event: 'startup_failed',
      errorType: error instanceof Error ? error.name : 'unknown',
      message: error instanceof Error ? error.message : 'Unknown startup error',
    }),
  )
  process.exit(1)
})
