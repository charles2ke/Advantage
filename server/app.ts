import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  adjustmentPreviewsMatch,
  previewAdjustment,
  validateAdjustment,
} from '../src/domain/adjustments'
import {
  claimsInPeriod,
  isClaimOpen,
  matchesClaimFilter,
  MAX_ATTACHMENT_BYTES,
  validateClaimInput,
  type ClaimFilter,
} from '../src/domain/claims'
import { notificationsOn, type Notification } from '../src/domain/notifications'
import {
  cancellationBalance,
  countPoliciesInForce,
  filterPolicies,
  isRenewable,
  policyStatusOn,
  previewRenewal,
  renewalPreviewsMatch,
  type PolicyFilterStatus,
  type RenewalPreview,
} from '../src/domain/policies'
import { policyPeriods } from '../src/domain/periods'
import { quoteStatus, ratePremium } from '../src/domain/rating'
import { availableProducts } from '../src/domain/settings'
import { getMarket } from '../src/domain/markets'
import { appReducer, type AppAction } from '../src/state/appReducer'
import { createBackup, readBackup } from '../src/state/backup'
import {
  claimsForPolicy,
  policyByNumber,
  policyForQuote,
} from '../src/state/selectors'
import type { AppState } from '../src/state/storage'
import { memoryEvidenceStore, type EvidenceStore } from './evidence'
import type { Mailer } from './mail'
import { checkPassword, hashPassword, wasteTime } from './passwords'
import type { Book, Customer, ServerState, StateStore } from './store'
import {
  parseAcceptance,
  parseAgreedBalance,
  parseAgreedRenewal,
  parseAdjustment,
  parseClaimAdvance,
  parseClaimInput,
  parseIds,
  parseInstalmentId,
  parseLogin,
  parseNewPassword,
  parsePasswordChange,
  parsePaymentMethod,
  parseQuoteInput,
  parseRegistration,
  parseSettings,
  readOptionalId,
} from './validation'

export interface ApiOptions {
  store: StateStore
  /** Where the photos and documents sent with claims are kept. In memory unless given. */
  evidence?: EvidenceStore
  /** Sends reminders by email. Without one, reminders are only returned by the API. */
  mailer?: Mailer
  /** Secret of the operator, who can reach every customer's records and change the settings. */
  apiToken: string
  /** Whether customers can create their own accounts. Off unless explicitly enabled. */
  allowRegistration?: boolean
  /** Sign-in attempts each client may make per window. */
  loginLimit?: { windowMs: number; max: number }
  /** Browser origins allowed to call the API, for example https://charles2ke.github.io. */
  allowedOrigins?: string[]
  /** Requests each client may make per window before receiving 429. */
  rateLimit?: { windowMs: number; max: number }
  /** Use the last X-Forwarded-For address, added by the proxy in front, as the client. */
  trustProxy?: boolean
  /** Largest request body accepted, in bytes. Restoring a backup allows ten times this. */
  maxBodyBytes?: number
  now?: () => Date
  newId?: () => string
}

export const MIN_API_TOKEN_LENGTH = 32
const DEFAULT_RATE_LIMIT = { windowMs: 60_000, max: 120 }
const DEFAULT_LOGIN_LIMIT = { windowMs: 60_000, max: 10 }
/** Attempts to sign in to one account from one client before it has to wait. */
const ACCOUNT_LOGIN_LIMIT = { windowMs: 15 * 60_000, max: 20 }
const DEFAULT_MAX_BODY_BYTES = 64 * 1024
const SESSION_MS = 12 * 60 * 60 * 1000
const MAX_SESSIONS = 10
/** Photos and documents each customer may keep in total. */
const MAX_EVIDENCE_BYTES = 200 * 1024 * 1024
/** Claim updates older than this are history, not news worth an email. */
const CLAIM_EMAIL_MS = 7 * 24 * 60 * 60 * 1000

/** Answered as JSON with a status code; thrown to end a request early. */
class HttpError extends Error {
  readonly status: number
  readonly errors: string[]
  readonly headers: Record<string, string>

  constructor(status: number, errors: string[], headers: Record<string, string> = {}) {
    super(errors[0])
    this.status = status
    this.errors = errors
    this.headers = headers
  }
}

interface Reply {
  status: number
  /** Sent as JSON, or as it is when it is a file. */
  body?: unknown
}

/** Who is calling: the operator, or one customer. */
interface Caller {
  isOperator: boolean
  /** The customer whose records are used, or null for the operator's own. */
  customerId: string | null
  /** Hash of the session token, for customers. */
  session?: string
}

interface RequestContext {
  params: string[]
  query: URLSearchParams
  caller: Caller
  /** Address of the client, for limiting attempts. */
  client: string
  hasBody: boolean
  body: () => Promise<unknown>
  file: () => Promise<Buffer>
}

interface Route {
  method: string
  pattern: RegExp
  /** Public routes return no customer data. */
  isPublic?: boolean
  /** Routes that reach beyond one customer's own records. */
  isOperatorOnly?: boolean
  maxBodyBytes?: number
  isBodyOptional?: boolean
  handle: (context: RequestContext) => Reply | Promise<Reply>
}

const securityHeaders: Record<string, string> = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-site',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

function bearerToken(header: string | undefined): string | undefined {
  const scheme = 'Bearer '
  return header?.startsWith(scheme) ? header.slice(scheme.length).trim() : undefined
}

const MAX_TRACKED_CLIENTS = 10_000

/**
 * Groups IPv6 clients by their /64 network, which one subscriber usually
 * holds whole, so rotating addresses inside it does not get a new allowance.
 */
export function rateLimitKey(address: string): string {
  const plain = address.split('%')[0].toLowerCase()
  if (!plain.includes(':')) {
    return plain
  }
  if (plain.startsWith('::ffff:') && plain.includes('.')) {
    return plain.slice('::ffff:'.length)
  }
  const [head, tail] = plain.split('::')
  const start = head ? head.split(':') : []
  const end = tail ? tail.split(':') : []
  const groups =
    tail === undefined ? start : [...start, ...Array(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end]
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`
}

/**
 * Counts requests per client in fixed windows. At most MAX_TRACKED_CLIENTS
 * are tracked: expired windows are cleared at most once a window, and the
 * oldest client is forgotten when the table is still full, so a flood of new
 * addresses can neither grow memory nor make every request scan the table.
 */
function createRateLimiter({ windowMs, max }: { windowMs: number; max: number }) {
  const clients = new Map<string, { count: number; resetAt: number }>()
  let nextSweep = 0
  return (client: string, now: number) => {
    let entry = clients.get(client)
    if (!entry || entry.resetAt <= now) {
      clients.delete(client)
      if (clients.size >= MAX_TRACKED_CLIENTS && now >= nextSweep) {
        nextSweep = now + windowMs
        for (const [key, value] of clients) {
          if (value.resetAt <= now) {
            clients.delete(key)
          }
        }
      }
      if (clients.size >= MAX_TRACKED_CLIENTS) {
        clients.delete(clients.keys().next().value!)
      }
      entry = { count: 0, resetAt: now + windowMs }
      clients.set(client, entry)
    }
    entry.count += 1
    return {
      allowed: entry.count <= max,
      remaining: Math.max(0, max - entry.count),
      retryAfter: Math.ceil((entry.resetAt - now) / 1000),
      limit: max,
    }
  }
}

function readBytes(request: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(request.headers['content-length'])
  if (Number.isFinite(declared) && declared > limit) {
    return Promise.reject(new HttpError(413, [`The request body must be no larger than ${limit} bytes.`]))
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    request.on('data', (chunk: Buffer) => {
      if (failed) {
        return
      }
      size += chunk.length
      if (size > limit) {
        failed = true
        reject(new HttpError(413, [`The request body must be no larger than ${limit} bytes.`]))
        request.resume()
        return
      }
      chunks.push(chunk)
    })
    request.on('error', (error) => {
      if (!failed) {
        failed = true
        reject(error)
      }
    })
    request.on('end', () => {
      if (!failed) {
        resolve(Buffer.concat(chunks))
      }
    })
  })
}

async function readBody(request: IncomingMessage, limit: number): Promise<unknown> {
  const type = request.headers['content-type'] ?? ''
  if (!/^application\/json(;|$)/i.test(type)) {
    throw new HttpError(415, ['Send the request body as application/json.'])
  }
  const bytes = await readBytes(request, limit)
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new HttpError(400, ['The request body is not valid JSON.'])
  }
}

function hasBody(request: IncomingMessage): boolean {
  return (
    request.headers['transfer-encoding'] !== undefined ||
    Number(request.headers['content-length'] ?? 0) > 0
  )
}

function references(book: Book): string[] {
  return [
    ...book.quotes.map((quote) => quote.reference),
    ...book.policies.map((policy) => policy.policyNumber),
    ...book.claims.map((claim) => claim.reference),
  ]
}

function customerView(customer: Customer) {
  return { id: customer.id, name: customer.name, email: customer.email, createdAt: customer.createdAt }
}

function param(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new HttpError(400, ['The address is not valid.'])
  }
}

function unprocessable(errors: string[]): never {
  throw new HttpError(422, errors)
}

/**
 * The Advantage platform API. Every change goes through the same reducer and
 * domain rules as the browser app, is written to the store before it is
 * acknowledged, and is applied one at a time so concurrent requests can never
 * hand out the same reference twice. Reads are served from memory.
 *
 * Each customer has a book of quotes, policies and claims of their own. A
 * request is given one book when it is authenticated and its handler can only
 * reach that one, so a customer cannot name another customer's records.
 */
export async function createApi(options: ApiOptions) {
  if (options.apiToken.length < MIN_API_TOKEN_LENGTH) {
    throw new Error(`The API token must be at least ${MIN_API_TOKEN_LENGTH} characters long.`)
  }
  const { store } = options
  const now = options.now ?? (() => new Date())
  const newId = options.newId ?? randomUUID
  const expectedToken = digest(options.apiToken)
  const allowedOrigins = new Set(options.allowedOrigins ?? [])
  const limit = createRateLimiter(options.rateLimit ?? DEFAULT_RATE_LIMIT)
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES

  const evidence = options.evidence ?? memoryEvidenceStore()
  const limitLogin = createRateLimiter(options.loginLimit ?? DEFAULT_LOGIN_LIMIT)
  const limitAccount = createRateLimiter(ACCOUNT_LOGIN_LIMIT)

  let state: ServerState = await store.load()
  let queue: Promise<unknown> = Promise.resolve()
  const evidenceGates = new Map<string, {
    active: Set<Promise<unknown>>
    discarding: Promise<void> | null
  }>()

  /** Runs changes one after another; the state only moves on once it is saved. */
  function exclusive<T>(change: () => Promise<T>): Promise<T> {
    const result = queue.then(change, change)
    queue = result.catch(() => undefined)
    return result
  }

  function evidenceGate(key: string) {
    let gate = evidenceGates.get(key)
    if (!gate) {
      gate = { active: new Set(), discarding: null }
      evidenceGates.set(key, gate)
    }
    return gate
  }

  function releaseEvidenceGate(key: string, gate: ReturnType<typeof evidenceGate>) {
    if (!gate.active.size && !gate.discarding && evidenceGates.get(key) === gate) {
      evidenceGates.delete(key)
    }
  }

  function trackEvidenceUpload<T>(key: string, change: () => Promise<T>): Promise<T> {
    const gate = evidenceGate(key)
    if (gate.discarding) {
      return gate.discarding.then(() => {
        throw new HttpError(409, ['This file is being discarded.'])
      })
    }
    let result: Promise<T>
    result = Promise.resolve().then(change)
    gate.active.add(result)
    const settled = () => {
      gate.active.delete(result)
      releaseEvidenceGate(key, gate)
    }
    void result.then(settled, settled)
    return result
  }

  function trackEvidenceDiscard(
    key: string,
    change: () => Promise<void>,
  ): Promise<void> {
    const gate = evidenceGate(key)
    if (gate.discarding) return gate.discarding
    const discarding = (async () => {
      await Promise.allSettled([...gate.active])
      await change()
    })()
    gate.discarding = discarding
    const settled = () => {
      gate.discarding = null
      releaseEvidenceGate(key, gate)
    }
    void discarding.then(settled, settled)
    return discarding
  }

  /** Saves a new state and only then makes it the current one. Call inside exclusive. */
  async function commit(next: ServerState): Promise<void> {
    try {
      await store.save(next)
    } catch (error) {
      console.error('Could not save the platform state', error)
      throw new HttpError(503, ['The change could not be saved. Try again later.'])
    }
    state = next
  }

  function customers(): Customer[] {
    return state.customers ?? []
  }

  /** The records one caller works with, as the reducer and the domain rules expect them. */
  function bookState(customerId: string | null): AppState {
    const { settings, sequences } = state
    const book: Book | undefined =
      customerId === null ? state : customers().find((customer) => customer.id === customerId)
    if (!book) {
      throw new HttpError(404, ['There is no customer with this id.'])
    }
    const { quotes, policies, claims, dismissedNotifications } = book
    return { settings, sequences, quotes, policies, claims, dismissedNotifications }
  }

  function withCustomer(id: string, change: (customer: Customer) => Customer): ServerState {
    return {
      ...state,
      customers: customers().map((customer) => (customer.id === id ? change(customer) : customer)),
    }
  }

  /** Puts a changed book back, with the settings and reference numbers every book shares. */
  function withBook(customerId: string | null, next: AppState): ServerState {
    if (customerId === null) {
      return { ...state, ...next }
    }
    const { settings, sequences, ...book } = next
    return { ...withCustomer(customerId, (customer) => ({ ...customer, ...book })), settings, sequences }
  }

  function dispatch(
    caller: Caller,
    action: AppAction | ((current: AppState) => AppAction),
    refused: (current: AppState) => string[],
    refusalStatus = 409,
  ): Promise<AppState> {
    return exclusive(async () => {
      revalidateSession(caller)
      const current = bookState(caller.customerId)
      const next = appReducer(current, typeof action === 'function' ? action(current) : action)
      if (next === current) {
        throw new HttpError(refusalStatus, refused(current))
      }
      await commit(withBook(caller.customerId, next))
      return next
    })
  }

  /** The identifier the client chose for a new record, or a new one. */
  function recordId(chosen: string | undefined, existing: { id: string }[]): string {
    if (chosen !== undefined && existing.some((record) => record.id === chosen)) {
      throw new HttpError(409, ['There is already a record with this id.'])
    }
    return chosen ?? newId()
  }

  function optionalId(payload: unknown): string | undefined {
    const parsed = readOptionalId(payload)
    if (!parsed.ok) {
      unprocessable(parsed.errors)
    }
    return parsed.value
  }

  function quoteView(book: AppState, quote: AppState['quotes'][number], on: Date) {
    const policy = policyForQuote(book, quote.reference)
    return {
      ...quote,
      status: policy ? 'bought' : quoteStatus(quote, book.settings, on),
      ...(policy ? { policyNumber: policy.policyNumber } : {}),
    }
  }

  function policyView(policy: AppState['policies'][number], on: Date) {
    return { ...policy, status: policyStatusOn(policy, on), renewable: isRenewable(policy, on) }
  }

  function findPolicy({ customerId }: Caller, policyNumber: string) {
    const policy = policyByNumber(bookState(customerId), param(policyNumber))
    if (!policy) {
      throw new HttpError(404, ['There is no policy with this number.'])
    }
    return policy
  }

  function findAttachment({ customerId }: Caller, params: string[]) {
    const [claimId, attachmentId] = params.map(param)
    const claim = bookState(customerId).claims.find((candidate) => candidate.id === claimId)
    const attachment = claim?.attachments?.find((candidate) => candidate.id === attachmentId)
    if (!attachment) {
      throw new HttpError(404, ['There is no such file on this claim.'])
    }
    // The owner is part of the key, so one customer's key can never name another's file.
    return { attachment, key: JSON.stringify([customerId, claimId, attachmentId]) }
  }

  /** Starts a session and returns its token, which is only ever kept as a hash. */
  function newSession() {
    const token = randomBytes(32).toString('base64url')
    const expiresAt = new Date(now().getTime() + SESSION_MS).toISOString()
    return { token, expiresAt, session: { tokenHash: digest(token).toString('hex'), expiresAt } }
  }

  function countLogin(client: string): void {
    const attempts = limitLogin(client, Date.now())
    if (!attempts.allowed) {
      throw new HttpError(429, ['Too many attempts. Try again shortly.'], {
        'Retry-After': String(attempts.retryAfter),
      })
    }
  }

  function authenticate(request: IncomingMessage, query: URLSearchParams): Caller {
    const token = bearerToken(request.headers.authorization)
    const refused = () =>
      new HttpError(401, ['Send a valid API token in the Authorization header.'], {
        'WWW-Authenticate': 'Bearer',
      })
    if (!token) {
      throw refused()
    }
    const hash = digest(token)
    // Compared in constant time, so the response time does not reveal how much of it matched.
    if (timingSafeEqual(expectedToken, hash)) {
      const customerId = query.get('customer')
      if (customerId !== null) {
        bookState(customerId)
      }
      return { isOperator: true, customerId }
    }
    const session = hash.toString('hex')
    const on = now().toISOString()
    const customer = customers().find((candidate) =>
      candidate.sessions.some((item) => item.tokenHash === session && item.expiresAt > on),
    )
    if (!customer) {
      throw refused()
    }
    if (query.has('customer')) {
      throw new HttpError(403, ['Only the operator can choose a customer.'])
    }
    return { isOperator: false, customerId: customer.id, session }
  }

  function revalidateSession(caller: Caller): void {
    if (caller.isOperator) {
      return
    }
    const live = customers().find((customer) => customer.id === caller.customerId)
    const on = now().toISOString()
    if (
      !caller.session ||
      !live?.sessions.some((session) => session.tokenHash === caller.session && session.expiresAt > on)
    ) {
      throw new HttpError(401, ['That session has changed. Sign in again.'])
    }
  }

  function requireCustomer({ isOperator, customerId }: Caller): Customer {
    const customer = customers().find((candidate) => candidate.id === customerId)
    if (isOperator || !customer) {
      throw new HttpError(403, ['Sign in as a customer to use this address.'])
    }
    return customer
  }

  let reminding: Promise<void> | undefined

  async function remind(mailer: Mailer): Promise<void> {
    const on = now()
    for (const customerId of [null, ...customers().map((customer) => customer.id)]) {
      const book = bookState(customerId)
      const customer = customers().find((candidate) => candidate.id === customerId)
      const locale = getMarket(book.settings.market).locale
      const current = notificationsOn(book, on, locale)
      const already = new Set((customer ?? state).notified ?? [])
      const dismissed = new Set(book.dismissedNotifications)
      const sent: string[] = []
      const isNews = (item: Notification) =>
        item.kind !== 'claim-updated' || on.getTime() - new Date(item.at).getTime() <= CLAIM_EMAIL_MS
      for (const item of current) {
        const to = customer?.email ?? item.email
        if (!to || already.has(item.id) || dismissed.has(item.id) || !isNews(item)) {
          continue
        }
        try {
          await mailer({ to, subject: `${book.settings.brandName}: ${item.title}`, text: item.message })
          sent.push(item.id)
        } catch (error) {
          // It is not marked as sent, so the next run tries again.
          console.error('Could not send a reminder', error instanceof Error ? error.message : error)
        }
      }
      if (sent.length > 0) {
        const live = new Set(current.map((item) => item.id))
        await exclusive(() => {
          const update = (previous: string[] = []) => [...previous.filter((id) => live.has(id)), ...sent]
          return commit(
            customerId === null
              ? { ...state, notified: update(state.notified) }
              : withCustomer(customerId, (item) => ({ ...item, notified: update(item.notified) })),
          )
        })
      }
    }
  }

  /** Emails each reminder once. A run already going on is joined rather than repeated. */
  function sendReminders(): Promise<void> {
    if (!options.mailer) {
      return Promise.resolve()
    }
    reminding ??= remind(options.mailer).finally(() => {
      reminding = undefined
    })
    return reminding
  }

  const routes: Route[] = [
    {
      method: 'GET',
      pattern: /^\/api\/health$/,
      isPublic: true,
      handle: () => ({ status: 200, body: { status: 'ok' } }),
    },
    {
      method: 'GET',
      pattern: /^\/api\/products$/,
      isPublic: true,
      handle: () => ({ status: 200, body: { products: availableProducts(state.settings) } }),
    },
    {
      // Prices a quote without saving it or looking at existing policies.
      method: 'POST',
      pattern: /^\/api\/quotes\/price$/,
      isPublic: true,
      handle: async ({ body }) => {
        const on = now()
        const parsed = parseQuoteInput(await body(), state.settings, 0, on)
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        return { status: 200, body: { premium: ratePremium(parsed.value, on, state.settings) } }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/quotes$/,
      handle: ({ caller }) => {
        const on = now()
        const book = bookState(caller.customerId)
        return { status: 200, body: { quotes: book.quotes.map((quote) => quoteView(book, quote, on)) } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/quotes$/,
      handle: async ({ body, caller }) => {
        const payload = await body()
        const chosen = optionalId(payload)
        const on = now()
        let id = ''
        let errors: string[] = []
        const next = await exclusive(async () => {
          revalidateSession(caller)
          // The loyalty discount is worked out here, inside the queue, from the policies in force.
          const book = bookState(caller.customerId)
          id = recordId(chosen, book.quotes)
          const parsed = parseQuoteInput(
            payload,
            book.settings,
            countPoliciesInForce(book.policies, on),
            on,
          )
          if (!parsed.ok) {
            errors = parsed.errors
            return undefined
          }
          const changed = appReducer(book, {
            type: 'quote/created',
            id,
            input: parsed.value,
            now: on.toISOString(),
          })
          await commit(withBook(caller.customerId, changed))
          return changed
        })
        if (!next) {
          unprocessable(errors)
        }
        const quote = next.quotes.find((candidate) => candidate.id === id)!
        return { status: 201, body: { quote: quoteView(next, quote, on) } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/quotes\/([^/]+)\/accept$/,
      isBodyOptional: true,
      handle: async ({ params, body, caller }) => {
        const quoteId = param(params[0])
        const parsed = parseAcceptance(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const { id: chosen, frequency, paymentMethod } = parsed.value
        const on = now()
        let id = ''
        const next = await dispatch(
          caller,
          (book) => {
            id = recordId(chosen, book.policies)
            return { type: 'quote/accepted', id, quoteId, now: on.toISOString(), frequency, paymentMethod }
          },
          (book) => {
            const quote = book.quotes.find((candidate) => candidate.id === quoteId)
            if (!quote) {
              throw new HttpError(404, ['There is no quote with this id.'])
            }
            if (policyForQuote(book, quote.reference)) {
              return ['This quote has already been bought.']
            }
            return quoteStatus(quote, book.settings, on) === 'expired'
              ? ['This quote has expired. Ask for a new quote.']
              : ['This product is no longer on sale.']
          },
        )
        const policy = next.policies.find((candidate) => candidate.id === id)!
        return { status: 201, body: { policy: policyView(policy, on) } }
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/api\/quotes\/([^/]+)$/,
      handle: async ({ params, caller }) => {
        const quoteId = param(params[0])
        await dispatch(caller, { type: 'quote/discarded', quoteId }, (book) => {
          if (!book.quotes.some((candidate) => candidate.id === quoteId)) {
            throw new HttpError(404, ['There is no quote with this id.'])
          }
          return ['A quote that has been bought is kept as the record of the sale.']
        })
        return { status: 204 }
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/api\/claims\/([^/]+)\/evidence\/([^/]+)$/,
      handle: async ({ params, caller }) => {
        const customer = requireCustomer(caller)
        const [claimId, attachmentId] = params.map(param)
        const requireClaim = () => {
          revalidateSession(caller)
          const claim = bookState(customer.id).claims.find((item) => item.id === claimId)
          if (!claim) throw new HttpError(404, ['There is no claim with this id.'])
          if (
            claim.status !== 'submitted' &&
            claim.attachments?.some((item) => item.id === attachmentId)
          ) {
            throw new HttpError(409, ['Claim evidence cannot be removed after review has started.'])
          }
          return claim
        }
        await exclusive(async () => requireClaim())
        const key = JSON.stringify([customer.id, claimId, attachmentId])
        await trackEvidenceDiscard(key, async () => {
          await exclusive(async () => {
            if (!requireClaim().attachments?.some((item) => item.id === attachmentId)) return
            await commit(
              withCustomer(customer.id, (item) => ({
                ...item,
                claims: item.claims.map((claim) =>
                  claim.id === claimId
                    ? {
                        ...claim,
                        attachments: claim.attachments?.filter(
                          (candidate) => candidate.id !== attachmentId,
                        ),
                      }
                    : claim,
                ),
              })),
            )
          })
          // Bytes go only once the record is saved. A repeated request retries a failed removal.
          await evidence.remove(key)
        })
        return { status: 204 }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/policies$/,
      handle: ({ query, caller }) => {
        const status = query.get('status') ?? 'all'
        if (!['all', 'active', 'lapsed', 'cancelled'].includes(status)) {
          throw new HttpError(400, ['The status must be all, active, lapsed or cancelled.'])
        }
        const on = now()
        const policies = filterPolicies(
          bookState(caller.customerId).policies,
          { query: (query.get('q') ?? '').slice(0, 100), status: status as PolicyFilterStatus },
          on,
        )
        return { status: 200, body: { policies: policies.map((policy) => policyView(policy, on)) } }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/policies\/([^/]+)$/,
      handle: ({ params, caller }) => {
        const policy = findPolicy(caller, params[0])
        return {
          status: 200,
          body: {
            policy: policyView(policy, now()),
            claims: claimsForPolicy(bookState(caller.customerId), policy.policyNumber),
          },
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/policies\/([^/]+)\/cancel\/preview$/,
      handle: async ({ params, caller }) => {
        const preview = await exclusive(async () => {
          revalidateSession(caller)
          const policy = findPolicy(caller, params[0])
          if (policy.status === 'cancelled') {
            throw new HttpError(409, ['This policy has already been cancelled.'])
          }
          const book = bookState(caller.customerId)
          const on = now()
          const balance = cancellationBalance(policy, on, book.claims)
          const claimMade = policyPeriods(policy).some(
            (period) =>
              new Date(period.endDate) > on &&
              claimsInPeriod(policy, period, book.claims).length > 0,
          )
          return {
            balance,
            refund: Math.max(0, -balance),
            claimMade,
            previewedAt: on.toISOString(),
          }
        })
        return { status: 200, body: { preview } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/policies\/([^/]+)\/renew\/preview$/,
      handle: async ({ params, caller }) => {
        const preview = await exclusive(async () => {
          revalidateSession(caller)
          const policy = findPolicy(caller, params[0])
          const book = bookState(caller.customerId)
          const on = now()
          if (!isRenewable(policy, on)) {
            throw new HttpError(409, [
              'This policy cannot be renewed yet. Renewal opens 30 days before the cover ends.',
            ])
          }
          return previewRenewal(policy, {
            on,
            settings: book.settings,
            existingPolicies: countPoliciesInForce(book.policies, on, policy.id),
          })
        })
        return { status: 200, body: { preview } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/policies\/([^/]+)\/cancel$/,
      isBodyOptional: true,
      handle: async ({ params, body, hasBody, caller }) => {
        const { id } = findPolicy(caller, params[0])
        let agreedBalance: number | undefined
        if (hasBody) {
          const parsed = parseAgreedBalance(await body())
          if (!parsed.ok) {
            unprocessable(parsed.errors)
          }
          agreedBalance = parsed.value
        }
        let on = new Date(0)
        const next = await dispatch(
          caller,
          (current) => {
            on = now()
            const policy = current.policies.find((candidate) => candidate.id === id)
            if (!policy) {
              throw new HttpError(404, ['There is no policy with this number.'])
            }
            if (policy.status === 'cancelled') {
              return {
                type: 'policy/cancelled',
                policyId: id,
                now: on.toISOString(),
                agreedBalance,
              }
            }
            const balance = cancellationBalance(policy, on, current.claims)
            if (agreedBalance !== undefined && agreedBalance !== balance) {
              throw new HttpError(422, [
                'The agreed balance no longer matches the cancellation preview. Preview cancellation again.',
              ])
            }
            return {
              type: 'policy/cancelled',
              policyId: id,
              now: on.toISOString(),
              agreedBalance: balance,
            }
          },
          () => ['This policy has already been cancelled.'],
        )
        const policy = next.policies.find((candidate) => candidate.id === id)!
        return { status: 200, body: { policy: policyView(policy, on) } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/policies\/([^/]+)\/renew$/,
      isBodyOptional: true,
      handle: async ({ params, body, hasBody, caller }) => {
        const { id } = findPolicy(caller, params[0])
        let agreedPremium: RenewalPreview | undefined
        if (hasBody) {
          const parsed = parseAgreedRenewal(await body())
          if (!parsed.ok) {
            unprocessable(parsed.errors)
          }
          agreedPremium = parsed.value
        }
        let on = new Date(0)
        const next = await dispatch(
          caller,
          (current) => {
            on = now()
            const policy = current.policies.find((candidate) => candidate.id === id)
            if (!policy || !isRenewable(policy, on)) {
              return {
                type: 'policy/renewed',
                policyId: id,
                now: on.toISOString(),
                agreedPremium,
              }
            }
            const preview = previewRenewal(policy, {
              on,
              settings: current.settings,
              existingPolicies: countPoliciesInForce(current.policies, on, policy.id),
            })
            if (agreedPremium !== undefined && !renewalPreviewsMatch(agreedPremium, preview)) {
              throw new HttpError(422, [
                'The agreed renewal preview no longer matches the policy terms or premium. Preview renewal again.',
              ])
            }
            return {
              type: 'policy/renewed',
              policyId: id,
              now: on.toISOString(),
              agreedPremium: preview,
            }
          },
          () => [
            'This policy cannot be renewed yet. Renewal opens 30 days before the cover ends.',
          ],
        )
        const policy = next.policies.find((candidate) => candidate.id === id)!
        return { status: 200, body: { policy: policyView(policy, on) } }
      },
    },
    {
      // Shows what a mid-term change would cost without making it.
      method: 'POST',
      pattern: /^\/api\/policies\/([^/]+)\/adjustments\/preview$/,
      handle: async ({ params, body, caller }) => {
        const parsed = parseAdjustment(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const { change } = parsed.value
        const policy = findPolicy(caller, params[0])
        const { settings, claims, policies } = bookState(caller.customerId)
        const on = now()
        const locale = getMarket(settings.market).locale
        const existingPolicies = countPoliciesInForce(policies, on, policy.id)
        const problems = validateAdjustment(
          policy,
          change,
          on,
          claims,
          settings,
          locale,
          existingPolicies,
        )
        if (problems.length > 0) {
          unprocessable(problems)
        }
        return {
          status: 200,
          body: { preview: previewAdjustment(policy, change, { now: on, settings, claims, existingPolicies, locale }) },
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/policies\/([^/]+)\/adjustments$/,
      handle: async ({ params, body, caller }) => {
        const parsed = parseAdjustment(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const { change, id = newId(), agreedPreview } = parsed.value
        const { id: policyId } = findPolicy(caller, params[0])
        let on = new Date(0)
        const next = await dispatch(
          caller,
          (current) => {
            on = now()
            const policy = current.policies.find((candidate) => candidate.id === policyId)
            const reused = policy &&
              [...(policy.previousPeriods ?? []), policy].some((period) =>
                period.endorsements?.some((endorsement) => endorsement.id === id),
              )
            if (reused) {
              throw new HttpError(409, ['There is already a change with this id.'])
            }
            const locale = getMarket(current.settings.market).locale
            const existingPolicies = countPoliciesInForce(current.policies, on, policyId)
            const problems = validateAdjustment(
              policy,
              change,
              on,
              current.claims,
              current.settings,
              locale,
              existingPolicies,
            )
            if (problems.length > 0) {
              throw new HttpError(422, problems)
            }
            if (!agreedPreview) {
              throw new HttpError(422, [
                'Preview the change and send the agreed adjustment preview.',
              ])
            }
            const preview = previewAdjustment(policy!, change, {
              now: on,
              settings: current.settings,
              claims: current.claims,
              existingPolicies,
              locale,
            })
            if (!adjustmentPreviewsMatch(agreedPreview, preview)) {
              throw new HttpError(422, [
                'The agreed adjustment preview no longer matches the server preview. Preview the change again.',
              ])
            }
            return {
              type: 'policy/adjusted',
              id,
              policyId,
              change,
              now: on.toISOString(),
            }
          },
          ({ policies, claims, settings }) => {
            const policy = policies.find((candidate) => candidate.id === policyId)
            const existingPolicies = countPoliciesInForce(policies, on, policyId)
            return validateAdjustment(
              policy,
              change,
              on,
              claims,
              settings,
              getMarket(settings.market).locale,
              existingPolicies,
            )
          },
          422,
        )
        const policy = next.policies.find((candidate) => candidate.id === policyId)!
        return { status: 200, body: { policy: policyView(policy, on) } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/policies\/([^/]+)\/payments$/,
      handle: async ({ params, body, caller }) => {
        const parsed = parseInstalmentId(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const { id } = findPolicy(caller, params[0])
        const on = now()
        const next = await dispatch(
          caller,
          { type: 'payment/made', policyId: id, instalmentId: parsed.value, now: on.toISOString() },
          () => ['There is no unpaid instalment with this id.'],
        )
        const policy = next.policies.find((candidate) => candidate.id === id)!
        return { status: 200, body: { policy: policyView(policy, on) } }
      },
    },
    {
      method: 'PUT',
      pattern: /^\/api\/policies\/([^/]+)\/payment-method$/,
      handle: async ({ params, body, caller }) => {
        const parsed = parsePaymentMethod(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const { id } = findPolicy(caller, params[0])
        const next = await dispatch(
          caller,
          { type: 'policy/payment-method-set', policyId: id, method: parsed.value },
          () => ['The payment method could not be saved.'],
        )
        const policy = next.policies.find((candidate) => candidate.id === id)!
        return { status: 200, body: { policy: policyView(policy, now()) } }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/claims$/,
      handle: ({ query, caller }) => {
        const filter = query.get('status') ?? 'all'
        if (!['all', 'open', 'settled', 'declined'].includes(filter)) {
          throw new HttpError(400, ['The status must be all, open, settled or declined.'])
        }
        const claims = bookState(caller.customerId).claims.filter((claim) => matchesClaimFilter(claim, filter as ClaimFilter))
        return { status: 200, body: { claims } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/claims$/,
      handle: async ({ body, caller }) => {
        const payload = await body()
        const chosen = optionalId(payload)
        const parsed = parseClaimInput(payload)
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const input = parsed.value
        const on = now()
        let id = ''
        const next = await dispatch(
          caller,
          (book) => {
            const declared = book.claims
              .flatMap((claim) => claim.attachments ?? [])
              .reduce((total, attachment) => total + (attachment.id ? attachment.size : 0), 0)
            const submitted = input.attachments?.reduce((total, attachment) => total + attachment.size, 0) ?? 0
            if (declared + submitted > MAX_EVIDENCE_BYTES) {
              throw new HttpError(413, ['There is no room for more photos or documents.'])
            }
            id = recordId(chosen, book.claims)
            return { type: 'claim/created', id, input, now: on.toISOString() }
          },
          (book) => {
            throw new HttpError(
              422,
              validateClaimInput(
                input,
                policyByNumber(book, input.policyNumber),
                on,
                book.claims,
                getMarket(book.settings.market).locale,
              ),
            )
          },
        )
        return { status: 201, body: { claim: next.claims.find((candidate) => candidate.id === id) } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/claims\/([^/]+)\/advance$/,
      isOperatorOnly: true,
      handle: async ({ params, body, caller }) => {
        const reference = param(params[0])
        const parsed = parseClaimAdvance(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const next = await exclusive(async () => {
          revalidateSession(caller)
          const current = bookState(caller.customerId)
          const claim = current.claims.find((candidate) => candidate.reference === reference)
          if (!claim) {
            throw new HttpError(404, ['There is no claim with this reference.'])
          }
          if (parsed.value.status !== 'declined') {
            for (const attachment of claim.attachments ?? []) {
              if (!attachment.id) {
                continue
              }
              const key = JSON.stringify([caller.customerId, claim.id, attachment.id])
              const gate = evidenceGates.get(key)
              if (gate) {
                await Promise.allSettled([...gate.active])
              }
              const exists = evidence.exists
                ? await evidence.exists(key)
                : !!await evidence.read(key)
              if (!exists) {
                throw new HttpError(409, ['Claim evidence is missing for a declared file.'])
              }
            }
          }
          const advanced = appReducer(current, {
            type: 'claim/advanced',
            claimId: claim.id,
            status: parsed.value.status,
            note: parsed.value.note,
            now: now().toISOString(),
          })
          if (advanced === current) {
            throw new HttpError(
              409,
              [`This claim cannot move from ${claim.status} to ${parsed.value.status}.`],
            )
          }
          await commit(withBook(caller.customerId, advanced))
          return advanced
        })
        void sendReminders().catch((error: unknown) => console.error('Could not send reminders', error))
        return {
          status: 200,
          body: { claim: next.claims.find((candidate) => candidate.reference === reference) },
        }
      },
    },
    {
      method: 'PUT',
      pattern: /^\/api\/claims\/([^/]+)\/evidence\/([^/]+)$/,
      handle: async ({ params, file, caller }) => {
        const { attachment, key } = findAttachment(caller, params)
        const bytes = await file()
        if (bytes.length !== attachment.size) {
          unprocessable([`${attachment.name} is not the size the claim says it is.`])
        }
        const { write, name } = await exclusive(async () => {
          revalidateSession(caller)
          const current = findAttachment(caller, params)
          if (bytes.length !== current.attachment.size) {
            unprocessable([`${current.attachment.name} is not the size the claim says it is.`])
          }
          const kept = bookState(caller.customerId).claims
            .flatMap((claim) => claim.attachments ?? [])
            .reduce((total, item) => total + (item.id ? item.size : 0), 0)
          if (kept > MAX_EVIDENCE_BYTES) {
            throw new HttpError(413, ['There is no room for more photos or documents.'])
          }
          const write = trackEvidenceUpload(key, async () => {
            const stored = await evidence.read(key)
            if (stored) {
              return stored.equals(bytes)
            }
            if (await evidence.add(key, bytes)) {
              return true
            }
            const raced = await evidence.read(key)
            return raced?.equals(bytes) ?? false
          })
          return { write, name: current.attachment.name }
        })
        if (!(await write)) {
          throw new HttpError(409, [`${name} has already been stored.`])
        }
        return { status: 204 }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/claims\/([^/]+)\/evidence\/([^/]+)$/,
      handle: async ({ params, caller }) => {
        const bytes = await evidence.read(findAttachment(caller, params).key)
        if (!bytes) {
          throw new HttpError(404, ['The file has not been stored.'])
        }
        return { status: 200, body: bytes }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/notifications$/,
      handle: ({ caller }) => {
        const book = bookState(caller.customerId)
        const dismissed = new Set(book.dismissedNotifications)
        const notifications = notificationsOn(
          book,
          now(),
          getMarket(book.settings.market).locale,
        ).filter(
          (item) => !dismissed.has(item.id),
        )
        return { status: 200, body: { notifications } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/notifications\/dismiss$/,
      handle: async ({ body, caller }) => {
        const parsed = parseIds(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        await exclusive(async () => {
          revalidateSession(caller)
          const book = bookState(caller.customerId)
          const validIds = new Set([
            ...book.dismissedNotifications,
            ...notificationsOn(book, now(), getMarket(book.settings.market).locale).map((item) => item.id),
          ])
          if (parsed.value.some((id) => !validIds.has(id))) {
            throw new HttpError(422, ['One or more notifications are not available to dismiss.'])
          }
          const next = appReducer(book, { type: 'notifications/dismissed', ids: parsed.value })
          if (next !== book) {
            await commit(withBook(caller.customerId, next))
          }
        })
        return { status: 204 }
      },
    },
    {
      // Everything the browser app shows, in one request.
      method: 'GET',
      pattern: /^\/api\/state$/,
      handle: ({ caller }) => ({ status: 200, body: { state: bookState(caller.customerId) } }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/account$/,
      isPublic: true,
      handle: async ({ body, client }) => {
        if (options.allowRegistration !== true) {
          throw new HttpError(403, ['New accounts are not being accepted.'])
        }
        countLogin(client)
        const parsed = parseRegistration(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const { name, email, password } = parsed.value
        const passwordHash = await hashPassword(password)
        const { token, expiresAt, session } = newSession()
        const customer: Customer = {
          id: newId(),
          name,
          email,
          passwordHash,
          createdAt: now().toISOString(),
          sessions: [session],
          quotes: [],
          policies: [],
          claims: [],
          dismissedNotifications: [],
          sequences: { quote: 0, policy: 0, claim: 0 },
        }
        await exclusive(async () => {
          if (customers().some((candidate) => candidate.email === email)) {
            throw new HttpError(409, ['There is already an account with this email address.'])
          }
          await commit({ ...state, customers: [...customers(), customer] })
        })
        return { status: 201, body: { token, expiresAt, customer: customerView(customer) } }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/account$/,
      handle: ({ caller }) => ({ status: 200, body: { customer: customerView(requireCustomer(caller)) } }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/session$/,
      isPublic: true,
      handle: async ({ body, client }) => {
        countLogin(client)
        const parsed = parseLogin(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const { email, password } = parsed.value
        const refused = () => new HttpError(401, ['That email address or password is not right.'])
        // Counted before the password is checked, so guesses sent together cannot slip past, and
        // for every address, so the limit does not reveal which ones have an account.
        if (!limitAccount(JSON.stringify([email, client]), Date.now()).allowed) {
          throw new HttpError(429, ['Too many attempts to sign in to this account. Try again in 15 minutes.'])
        }
        const customer = customers().find((candidate) => candidate.email === email)
        if (!customer) {
          // Takes as long as a wrong password, so accounts cannot be found by timing.
          await wasteTime(password)
          throw refused()
        }
        if (!(await checkPassword(password, customer.passwordHash))) {
          throw refused()
        }
        const { token, expiresAt, session } = newSession()
        await exclusive(async () => {
          const current = customers().find((candidate) => candidate.id === customer.id)
          if (current?.passwordHash !== customer.passwordHash) {
            throw refused()
          }
          const on = now().toISOString()
          await commit(
            withCustomer(customer.id, (item) => ({
              ...item,
              sessions: [...item.sessions.filter((old) => old.expiresAt > on), session].slice(-MAX_SESSIONS),
            })),
          )
        })
        return { status: 201, body: { token, expiresAt, customer: customerView(customer) } }
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/api\/session$/,
      handle: async ({ caller }) => {
        const { id } = requireCustomer(caller)
        await exclusive(() => {
          revalidateSession(caller)
          return commit(
            withCustomer(id, (item) => ({
              ...item,
              sessions: item.sessions.filter((session) => session.tokenHash !== caller.session),
            })),
          )
        })
        return { status: 204 }
      },
    },
    {
      // Changing the password signs every other device out.
      method: 'PUT',
      pattern: /^\/api\/account\/password$/,
      handle: async ({ body, caller, client }) => {
        const customer = requireCustomer(caller)
        countLogin(client)
        const parsed = parsePasswordChange(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        if (!limitAccount(JSON.stringify([customer.email, client]), Date.now()).allowed) {
          throw new HttpError(429, ['Too many attempts to sign in to this account. Try again in 15 minutes.'])
        }
        if (!(await checkPassword(parsed.value.currentPassword, customer.passwordHash))) {
          throw new HttpError(403, ['The current password is not right.'])
        }
        const passwordHash = await hashPassword(parsed.value.password)
        await exclusive(async () => {
          const live = customers().find((item) => item.id === customer.id)
          if (!live || live.passwordHash !== customer.passwordHash) {
            throw new HttpError(409, ['The password changed. Try again with the latest account.'])
          }
          const on = now().toISOString()
          if (
            !caller.session ||
            !live.sessions.some((session) => session.tokenHash === caller.session && session.expiresAt > on)
          ) {
            throw new HttpError(401, ['That session has changed. Sign in again.'])
          }
          await commit(
            withCustomer(customer.id, (item) => ({
              ...item,
              passwordHash,
              sessions: item.sessions.filter((session) => session.tokenHash === caller.session),
            })),
          )
        })
        return { status: 204 }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/customers$/,
      isOperatorOnly: true,
      handle: () => ({
        status: 200,
        body: {
          customers: customers().map((customer) => ({
            ...customerView(customer),
            quotes: customer.quotes.length,
            policies: customer.policies.length,
            claims: customer.claims.length,
            openClaims: customer.claims.filter(isClaimOpen).length,
          })),
        },
      }),
    },
    {
      // For a customer who has forgotten their password and proved who they are.
      method: 'PUT',
      pattern: /^\/api\/customers\/([^/]+)\/password$/,
      isOperatorOnly: true,
      handle: async ({ params, body }) => {
        const id = param(params[0])
        bookState(id)
        const parsed = parseNewPassword(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const passwordHash = await hashPassword(parsed.value)
        await exclusive(() => commit(withCustomer(id, (item) => ({ ...item, passwordHash, sessions: [] }))))
        return { status: 204 }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/settings$/,
      handle: () => ({ status: 200, body: { settings: state.settings } }),
    },
    {
      method: 'PUT',
      pattern: /^\/api\/settings$/,
      isOperatorOnly: true,
      handle: async ({ body, caller }) => {
        const parsed = parseSettings(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const next = await dispatch(caller, { type: 'settings/updated', settings: parsed.value }, () => [])
        return { status: 200, body: { settings: next.settings } }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/backup$/,
      isOperatorOnly: true,
      handle: ({ caller }) => ({
        status: 200,
        body: JSON.parse(createBackup(bookState(caller.customerId), now())),
      }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/backup$/,
      isOperatorOnly: true,
      maxBodyBytes: maxBodyBytes * 10,
      handle: async ({ body, caller }) => {
        const result = readBackup(JSON.stringify(await body()))
        if (!result.ok) {
          unprocessable([result.error])
        }
        const restored = result.state
        await dispatch(
          caller,
          (book) => {
            const others: Book[] = [{ ...state, id: null }, ...customers()].filter(
              (item) => item.id !== caller.customerId,
            )
            const taken = new Set(others.flatMap(references))
            if (references(restored).some((reference) => taken.has(reference))) {
              throw new HttpError(409, ['The backup contains references that belong to another customer.'])
            }
            // Every book shares the reference numbers, so they can only ever go up.
            const { quote, policy, claim } = restored.sequences
            return {
              type: 'state/replaced',
              state: {
                ...restored,
                settings: caller.customerId === null ? restored.settings : book.settings,
                sequences: {
                  quote: Math.max(quote, book.sequences.quote),
                  policy: Math.max(policy, book.sequences.policy),
                  claim: Math.max(claim, book.sequences.claim),
                },
              },
            }
          },
          () => [],
        )
        return { status: 200, body: { summary: result.summary } }
      },
    },
  ]

  function clientAddress(request: IncomingMessage): string {
    const forwarded = request.headers['x-forwarded-for']
    if (options.trustProxy && typeof forwarded === 'string' && forwarded.trim()) {
      // The proxy appends the address it saw; anything before it was sent by the client.
      return rateLimitKey(forwarded.split(',').at(-1)!.trim())
    }
    return rateLimitKey(request.socket.remoteAddress ?? 'unknown')
  }

  function send(
    response: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string>,
  ): void {
    const payload = body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body)
    response.writeHead(status, {
      ...securityHeaders,
      ...headers,
      ...(payload === undefined
        ? {}
        : {
            ...(Buffer.isBuffer(payload)
              ? { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment' }
              : { 'Content-Type': 'application/json; charset=utf-8' }),
            'Content-Length': String(Buffer.byteLength(payload)),
          }),
    })
    response.end(payload)
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const headers: Record<string, string> = {}
    const origin = request.headers.origin
    if (origin && allowedOrigins.has(origin)) {
      headers['Access-Control-Allow-Origin'] = origin
      headers.Vary = 'Origin'
    }
    try {
      if (request.method === 'OPTIONS') {
        if (headers['Access-Control-Allow-Origin']) {
          headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE'
          headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type'
          headers['Access-Control-Max-Age'] = '600'
        }
        send(response, 204, undefined, headers)
        return
      }

      const client = clientAddress(request)
      const rate = limit(client, Date.now())
      headers['RateLimit-Limit'] = String(rate.limit)
      headers['RateLimit-Remaining'] = String(rate.remaining)
      if (!rate.allowed) {
        throw new HttpError(429, ['Too many requests. Try again shortly.'], {
          'Retry-After': String(rate.retryAfter),
        })
      }

      const url = new URL(request.url ?? '/', 'http://localhost')
      const matching = routes
        .map((route) => ({ route, match: route.pattern.exec(url.pathname) }))
        .filter((candidate) => candidate.match !== null)
      if (matching.length === 0) {
        throw new HttpError(404, ['There is nothing at this address.'])
      }
      const found = matching.find(({ route }) => route.method === request.method)
      if (!found) {
        throw new HttpError(405, ['This method is not allowed here.'], {
          Allow: [...new Set(matching.map(({ route }) => route.method))].join(', '),
        })
      }
      const { route, match } = found
      const caller = route.isPublic
        ? { isOperator: false, customerId: null }
        : authenticate(request, url.searchParams)
      if (route.isOperatorOnly && !caller.isOperator) {
        throw new HttpError(403, ['Only the operator can do this.'])
      }
      const reply = await route.handle({
        params: match!.slice(1),
        query: url.searchParams,
        caller,
        client,
        hasBody: hasBody(request),
        body: () =>
          route.isBodyOptional && !hasBody(request)
            ? Promise.resolve({})
            : readBody(request, route.maxBodyBytes ?? maxBodyBytes),
        file: () => readBytes(request, MAX_ATTACHMENT_BYTES),
      })
      send(response, reply.status, reply.body, headers)
    } catch (error) {
      if (error instanceof HttpError) {
        send(response, error.status, { errors: error.errors }, { ...headers, ...error.headers })
        return
      }
      console.error('Request failed', error)
      send(response, 500, { errors: ['Something went wrong. Try again later.'] }, headers)
    }
  }

  return {
    handle,
    sendReminders,
    /** The current state, for tests and diagnostics. */
    state: () => state,
    /** Resolves once every change that has started has been saved. */
    settled: () => exclusive(async () => undefined),
  }
}

/** Creates an HTTP server for the API with timeouts that stop slow clients holding connections open. */
export async function createApiServer(
  options: ApiOptions,
): Promise<{ server: Server; settled: () => Promise<void>; sendReminders: () => Promise<void> }> {
  const api = await createApi(options)
  const server = createServer(
    { requestTimeout: 60_000, headersTimeout: 10_000, keepAliveTimeout: 5_000, maxHeaderSize: 16 * 1024 },
    (request, response) => {
      void api.handle(request, response)
    },
  )
  server.maxHeadersCount = 64
  return { server, settled: api.settled, sendReminders: api.sendReminders }
}
