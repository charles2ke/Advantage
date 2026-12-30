import { isIP } from 'node:net'

export interface Mail {
  to: string
  subject: string
  text: string
}

export type Mailer = (mail: Mail) => Promise<void>

/** Hands each email to a service that sends it, as a JSON POST request. */
export function webhookMailer(url: string, token?: string): Mailer {
  const { protocol, hostname } = new URL(url)
  const host = hostname.toLowerCase().replace(/\.$/, '')
  const ipv4 = host.split('.')
  const isLoopback =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    (isIP(host) === 4 && ipv4[0] === '127') ||
    host === '[::1]'
  if (protocol !== 'https:' && !(protocol === 'http:' && isLoopback)) {
    throw new Error('The mail service address must use HTTPS or HTTP on localhost.')
  }
  return async (mail) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: ['Bearer', token].join(' ') } : {}),
      },
      body: JSON.stringify(mail),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    await response.body?.cancel()
    if (!response.ok) {
      throw new Error(`The mail service answered ${response.status}.`)
    }
  }
}
