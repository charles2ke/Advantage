export interface Mail {
  to: string
  subject: string
  text: string
}

export type Mailer = (mail: Mail) => Promise<void>

/** Hands each email to a service that sends it, as a JSON POST request. */
export function webhookMailer(url: string, token?: string): Mailer {
  const { protocol } = new URL(url)
  if (protocol !== 'https:' && protocol !== 'http:') {
    throw new Error('The address of the mail service must start with https:// or http://.')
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
