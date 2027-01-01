import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { constants as osConstants } from 'node:os'
import { matchesClaimFilter, validateClaimInput, type ClaimFilter } from '../src/domain/claims'
import {
  countPoliciesInForce,
  filterPolicies,
  isRenewable,
  policyStatusOn,
  type PolicyFilterStatus,
} from '../src/domain/policies'
import { quoteStatus, ratePremium } from '../src/domain/rating'
import { availableProducts } from '../src/domain/settings'
import { appReducer, type AppAction } from '../src/state/appReducer'
import { createBackup, readBackup } from '../src/state/backup'
import { claimsForPolicy, policyByNumber, policyForQuote } from '../src/state/selectors'
import type { AppState } from '../src/state/storage'
import type { StateStore } from './store'
import { parseClaimAdvance, parseClaimInput, parseQuoteInput, parseSettings } from './validation'

export interface ApiOptions {
  store: StateStore
  /** Secret clients send in the Authorization header to use the routes that hold customer data or change it. */
  apiToken: string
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
const DEFAULT_MAX_BODY_BYTES = 64 * 1024

function errorDiagnostics(error: unknown) {
  if (!(error instanceof Error)) {
    return { errorType: 'unknown' }
  }
  const errorType = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError', 'EvalError'].includes(
    error.name,
  )
    ? error.name
    : 'Error'
  const code = (error as NodeJS.ErrnoException).code
  const location = error.stack
    ?.split('\n')
    .map((line) => line.match(/(?:^|\/)(server\/(?:app|store)\.ts|dist-server\/main\.js):(\d{1,9}):(\d{1,9})(?:\)|$)/))
    .find((match) => match !== null)
  return {
    errorType,
    ...(typeof code === 'string' && Object.hasOwn(osConstants.errno, code) ? { errorCode: code } : {}),
    ...(location ? { errorLocation: `${location[1]}:${location[2]}:${location[3]}` } : {}),
  }
}

/** Answered as JSON with a status code; thrown to end a request early. */
class HttpError extends Error {
  readonly status: number
  readonly errors: string[]
  readonly headers: Record<string, string>
  readonly saveDiagnostics?: ReturnType<typeof errorDiagnostics>

  constructor(
    status: number,
    errors: string[],
    headers: Record<string, string> = {},
    saveDiagnostics?: ReturnType<typeof errorDiagnostics>,
  ) {
    super(errors[0])
    this.status = status
    this.errors = errors
    this.headers = headers
    this.saveDiagnostics = saveDiagnostics
  }
}

interface Reply {
  status: number
  body?: unknown
}

interface RequestContext {
  params: string[]
  query: URLSearchParams
  body: () => Promise<unknown>
}

interface Route {
  method: string
  pattern: RegExp
  /** Public routes return no customer data and change nothing. */
  isPublic?: boolean
  maxBodyBytes?: number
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

/** Compares in constant time, so the response time does not reveal how much of the token matched. */
function tokenMatches(expected: Buffer, header: string | undefined): boolean {
  const scheme = 'Bearer '
  if (!header?.startsWith(scheme)) {
    return false
  }
  return timingSafeEqual(expected, digest(header.slice(scheme.length).trim()))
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

function readBody(request: IncomingMessage, limit: number): Promise<unknown> {
  const type = request.headers['content-type'] ?? ''
  if (!/^application\/json(;|$)/i.test(type)) {
    return Promise.reject(new HttpError(415, ['Send the request body as application/json.']))
  }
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
      if (failed) {
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new HttpError(400, ['The request body is not valid JSON.']))
      }
    })
  })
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

  let state: AppState = await store.load()
  let queue: Promise<unknown> = Promise.resolve()

  /** Runs changes one after another; the state only moves on once it is saved. */
  function exclusive<T>(change: () => Promise<T>): Promise<T> {
    const result = queue.then(change, change)
    queue = result.catch(() => undefined)
    return result
  }

  /** Saves a new state and only then makes it the current one. Call inside exclusive. */
  async function commit(next: AppState): Promise<void> {
    try {
      await store.save(next)
    } catch (error) {
      throw new HttpError(
        503,
        ['The change could not be saved. Try again later.'],
        {},
        errorDiagnostics(error),
      )
    }
    state = next
  }

  function dispatch(action: AppAction, refused: () => string[]): Promise<AppState> {
    return exclusive(async () => {
      const next = appReducer(state, action)
      if (next === state) {
        throw new HttpError(409, refused())
      }
      await commit(next)
      return next
    })
  }

  function quoteView(quote: AppState['quotes'][number], on: Date) {
    const policy = policyForQuote(state, quote.reference)
    return {
      ...quote,
      status: policy ? 'bought' : quoteStatus(quote, state.settings, on),
      ...(policy ? { policyNumber: policy.policyNumber } : {}),
    }
  }

  function policyView(policy: AppState['policies'][number], on: Date) {
    return { ...policy, status: policyStatusOn(policy, on), renewable: isRenewable(policy, on) }
  }

  function findPolicy(policyNumber: string) {
    const policy = policyByNumber(state, param(policyNumber))
    if (!policy) {
      throw new HttpError(404, ['There is no policy with this number.'])
    }
    return policy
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
      handle: () => {
        const on = now()
        return { status: 200, body: { quotes: state.quotes.map((quote) => quoteView(quote, on)) } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/quotes$/,
      handle: async ({ body }) => {
        const payload = await body()
        const on = now()
        const id = newId()
        let errors: string[] = []
        const next = await exclusive(async () => {
          // The loyalty discount is worked out here, inside the queue, from the policies in force.
          const parsed = parseQuoteInput(
            payload,
            state.settings,
            countPoliciesInForce(state.policies, on),
            on,
          )
          if (!parsed.ok) {
            errors = parsed.errors
            return undefined
          }
          const changed = appReducer(state, {
            type: 'quote/created',
            id,
            input: parsed.value,
            now: on.toISOString(),
          })
          await commit(changed)
          return changed
        })
        if (!next) {
          unprocessable(errors)
        }
        const quote = next.quotes.find((candidate) => candidate.id === id)!
        return { status: 201, body: { quote: quoteView(quote, on) } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/quotes\/([^/]+)\/accept$/,
      handle: async ({ params }) => {
        const quoteId = param(params[0])
        const on = now()
        const id = newId()
        const next = await dispatch(
          { type: 'quote/accepted', id, quoteId, now: on.toISOString() },
          () => {
            const quote = state.quotes.find((candidate) => candidate.id === quoteId)
            if (!quote) {
              throw new HttpError(404, ['There is no quote with this id.'])
            }
            if (policyForQuote(state, quote.reference)) {
              return ['This quote has already been bought.']
            }
            return quoteStatus(quote, state.settings, on) === 'expired'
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
      handle: async ({ params }) => {
        const quoteId = param(params[0])
        await dispatch({ type: 'quote/discarded', quoteId }, () => {
          if (!state.quotes.some((candidate) => candidate.id === quoteId)) {
            throw new HttpError(404, ['There is no quote with this id.'])
          }
          return ['A quote that has been bought is kept as the record of the sale.']
        })
        return { status: 204 }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/policies$/,
      handle: ({ query }) => {
        const status = query.get('status') ?? 'all'
        if (!['all', 'active', 'lapsed', 'cancelled'].includes(status)) {
          throw new HttpError(400, ['The status must be all, active, lapsed or cancelled.'])
        }
        const on = now()
        const policies = filterPolicies(
          state.policies,
          { query: (query.get('q') ?? '').slice(0, 100), status: status as PolicyFilterStatus },
          on,
        )
        return { status: 200, body: { policies: policies.map((policy) => policyView(policy, on)) } }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/policies\/([^/]+)$/,
      handle: ({ params }) => {
        const policy = findPolicy(params[0])
        return {
          status: 200,
          body: {
            policy: policyView(policy, now()),
            claims: claimsForPolicy(state, policy.policyNumber),
          },
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/policies\/([^/]+)\/cancel$/,
      handle: async ({ params }) => {
        const { id } = findPolicy(params[0])
        const on = now()
        const next = await dispatch({ type: 'policy/cancelled', policyId: id, now: on.toISOString() }, () => [
          'This policy has already been cancelled.',
        ])
        const policy = next.policies.find((candidate) => candidate.id === id)!
        return { status: 200, body: { policy: policyView(policy, on) } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/policies\/([^/]+)\/renew$/,
      handle: async ({ params }) => {
        const { id } = findPolicy(params[0])
        const on = now()
        const next = await dispatch({ type: 'policy/renewed', policyId: id, now: on.toISOString() }, () => [
          'This policy cannot be renewed yet. Renewal opens 30 days before the cover ends.',
        ])
        const policy = next.policies.find((candidate) => candidate.id === id)!
        return { status: 200, body: { policy: policyView(policy, on) } }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/claims$/,
      handle: ({ query }) => {
        const filter = query.get('status') ?? 'all'
        if (!['all', 'open', 'settled', 'declined'].includes(filter)) {
          throw new HttpError(400, ['The status must be all, open, settled or declined.'])
        }
        const claims = state.claims.filter((claim) => matchesClaimFilter(claim, filter as ClaimFilter))
        return { status: 200, body: { claims } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/claims$/,
      handle: async ({ body }) => {
        const parsed = parseClaimInput(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const input = parsed.value
        const on = now()
        const id = newId()
        const next = await dispatch({ type: 'claim/created', id, input, now: on.toISOString() }, () => {
          throw new HttpError(
            422,
            validateClaimInput(input, policyByNumber(state, input.policyNumber), on, state.claims),
          )
        })
        return { status: 201, body: { claim: next.claims.find((candidate) => candidate.id === id) } }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/claims\/([^/]+)\/advance$/,
      handle: async ({ params, body }) => {
        const reference = param(params[0])
        const parsed = parseClaimAdvance(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const claim = state.claims.find((candidate) => candidate.reference === reference)
        if (!claim) {
          throw new HttpError(404, ['There is no claim with this reference.'])
        }
        const next = await dispatch(
          {
            type: 'claim/advanced',
            claimId: claim.id,
            status: parsed.value.status,
            note: parsed.value.note,
            now: now().toISOString(),
          },
          () => [`This claim cannot move from ${claim.status} to ${parsed.value.status}.`],
        )
        return { status: 200, body: { claim: next.claims.find((candidate) => candidate.id === claim.id) } }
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
      handle: async ({ body }) => {
        const parsed = parseSettings(await body())
        if (!parsed.ok) {
          unprocessable(parsed.errors)
        }
        const next = await dispatch({ type: 'settings/updated', settings: parsed.value }, () => [])
        return { status: 200, body: { settings: next.settings } }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/backup$/,
      handle: () => ({ status: 200, body: JSON.parse(createBackup(state, now())) }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/backup$/,
      maxBodyBytes: maxBodyBytes * 10,
      handle: async ({ body }) => {
        const result = readBackup(JSON.stringify(await body()))
        if (!result.ok) {
          unprocessable([result.error])
        }
        await dispatch({ type: 'state/replaced', state: result.state }, () => [])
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
    const payload = body === undefined ? undefined : JSON.stringify(body)
    response.writeHead(status, {
      ...securityHeaders,
      ...headers,
      ...(payload === undefined
        ? {}
        : {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': String(Buffer.byteLength(payload)),
          }),
    })
    response.end(payload)
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const requestId = randomUUID()
    const startedAt = Date.now()
    let routeName = 'unmatched'
    const headers: Record<string, string> = { 'X-Request-Id': requestId }
    const origin = request.headers.origin
    if (origin && allowedOrigins.has(origin)) {
      headers['Access-Control-Allow-Origin'] = origin
      headers['Access-Control-Expose-Headers'] = 'X-Request-Id'
      headers.Vary = 'Origin'
    }
    try {
      if (request.method === 'OPTIONS') {
        routeName = 'OPTIONS'
        if (headers['Access-Control-Allow-Origin']) {
          headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE'
          headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type'
          headers['Access-Control-Max-Age'] = '600'
        }
        send(response, 204, undefined, headers)
        return
      }

      const rate = limit(clientAddress(request), Date.now())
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
      routeName = matching[0].route.pattern.source
      const found = matching.find(({ route }) => route.method === request.method)
      if (!found) {
        throw new HttpError(405, ['This method is not allowed here.'], {
          Allow: [...new Set(matching.map(({ route }) => route.method))].join(', '),
        })
      }
      const { route, match } = found
      routeName = route.pattern.source
      if (!route.isPublic && !tokenMatches(expectedToken, request.headers.authorization)) {
        throw new HttpError(401, ['Send a valid API token in the Authorization header.'], {
          'WWW-Authenticate': 'Bearer',
        })
      }
      const reply = await route.handle({
        params: match!.slice(1),
        query: url.searchParams,
        body: () => readBody(request, route.maxBodyBytes ?? maxBodyBytes),
      })
      send(response, reply.status, reply.body, headers)
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.saveDiagnostics) {
          console.error(
            JSON.stringify({
              level: 'error',
              event: 'state_save_failed',
              requestId,
              ...error.saveDiagnostics,
            }),
          )
        }
        send(response, error.status, { errors: error.errors }, { ...headers, ...error.headers })
        return
      }
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'request_failed',
          requestId,
          ...errorDiagnostics(error),
        }),
      )
      send(response, 500, { errors: ['Something went wrong. Try again later.'] }, headers)
    } finally {
      console.info(
        JSON.stringify({
          level: response.statusCode >= 500 ? 'error' : 'info',
          event: 'http_request',
          requestId,
          method: request.method,
          route: routeName,
          statusCode: response.statusCode,
          durationMs: Date.now() - startedAt,
        }),
      )
    }
  }

  return {
    handle,
    /** The current state, for tests and diagnostics. */
    state: () => state,
    /** Resolves once every change that has started has been saved. */
    settled: () => exclusive(async () => undefined),
  }
}

/** Creates an HTTP server for the API with timeouts that stop slow clients holding connections open. */
export async function createApiServer(options: ApiOptions): Promise<{ server: Server; settled: () => Promise<void> }> {
  const api = await createApi(options)
  const server = createServer(
    { requestTimeout: 15_000, headersTimeout: 10_000, keepAliveTimeout: 5_000, maxHeaderSize: 16 * 1024 },
    (request, response) => {
      void api.handle(request, response)
    },
  )
  server.maxHeadersCount = 64
  return { server, settled: api.settled }
}
