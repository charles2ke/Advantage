import { isSupportedBaseUrl, normaliseBaseUrl } from '../integrations/http'
import type { ClaimAttachment } from '../domain/types'
import type { AppAction } from './appReducer'
import { coerceState, type AppState } from './storage'
import type { AdjustmentPreview, PolicyAdjustment } from '../domain/adjustments'
import type { RenewalPreview as PolicyRenewalPreview } from '../domain/policies'

/** A customer signed in to an Advantage API server. */
export interface RemoteSession {
  /** Address of the server, without a trailing slash. */
  url: string
  token: string
  expiresAt: string
  name: string
  email: string
  /** Server-assigned identity; absent in sessions saved by older versions. */
  customerId?: string
}

/** The server refused a request, or could not be reached (status 0). */
export class RemoteError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** Kept for this tab only, so closing it signs the customer out. */
export const SESSION_KEY = 'advantage.session.v1'

const TIMEOUT_MS = 15_000
/** Evidence files can be large and connections slow. */
const FILE_TIMEOUT_MS = 60_000

/** Address used when none is typed, set when the site is built with VITE_API_URL. */
export const defaultServerUrl: string = import.meta.env.VITE_API_URL ?? ''

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sessionStorageOrNull(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

export function loadSession(now: Date = new Date()): RemoteSession | null {
  try {
    const value: unknown = JSON.parse(sessionStorageOrNull()?.getItem(SESSION_KEY) ?? 'null')
    if (
      isRecord(value) &&
      typeof value.url === 'string' &&
      isSupportedBaseUrl(value.url) &&
      typeof value.token === 'string' &&
      typeof value.expiresAt === 'string' &&
      new Date(value.expiresAt) > now &&
      typeof value.name === 'string' &&
      typeof value.email === 'string'
    ) {
      const { url, token, expiresAt, name, email } = value
      const customerId = typeof value.customerId === 'string' && value.customerId
        ? value.customerId
        : undefined
      return { url, token, expiresAt, name, email, ...(customerId ? { customerId } : {}) }
    }
  } catch {
    // Nothing usable is stored, so the customer signs in again.
  }
  return null
}

export function storeSession(session: RemoteSession | null): void {
  try {
    if (session) {
      sessionStorageOrNull()?.setItem(SESSION_KEY, JSON.stringify(session))
    } else {
      sessionStorageOrNull()?.removeItem(SESSION_KEY)
    }
  } catch {
    // Storage is full or switched off: the session then ends when the page is reloaded.
  }
}

interface RemoteRequest {
  method: string
  path: string
  json?: unknown
  file?: Blob
  transfer?: boolean
}

/** Sends a request and returns the answer, turning every failure into a RemoteError. */
async function send(
  server: { url: string; token?: string },
  { method, path, json, file, transfer }: RemoteRequest,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), file || transfer ? FILE_TIMEOUT_MS : TIMEOUT_MS)
  let response: Response
  try {
    const answer = await fetch(`${server.url}/api${path}`, {
      method,
      headers: {
        ...(server.token ? { Authorization: ['Bearer', server.token].join(' ') } : {}),
        ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: file ?? (json === undefined ? undefined : JSON.stringify(json)),
      signal: controller.signal,
    })
    // Read to the end here, so that the time limit covers all of it and the connection is freed
    // even when the answer itself is not needed.
    const body = await answer.arrayBuffer()
    response = new Response(body.byteLength > 0 ? body : null, answer)
  } catch {
    throw new RemoteError(0, 'The server could not be reached. Check the connection and its address.')
  } finally {
    clearTimeout(timer)
  }
  if (response.ok) {
    return response
  }
  const body: unknown = await response.json().catch(() => null)
  const errors = isRecord(body) && Array.isArray(body.errors) ? body.errors : []
  const reasons = errors.filter((error): error is string => typeof error === 'string')
  throw new RemoteError(
    response.status,
    reasons.length > 0 ? reasons.join(' ') : `The server answered with status ${response.status}.`,
  )
}

async function sendJson(
  server: { url: string; token?: string },
  request: RemoteRequest,
): Promise<Record<string, unknown>> {
  const response = await send(server, request)
  const body: unknown = await response.json().catch(() => null)
  if (!isRecord(body)) {
    throw new RemoteError(response.status, 'The answer did not come from an Advantage server.')
  }
  return body
}

/** The problem with a server address, or undefined when it can be used. */
export function serverUrlProblem(url: string): string | undefined {
  return isSupportedBaseUrl(url.trim())
    ? undefined
    : 'Enter the address of the server, starting with https:// (or http:// on this computer).'
}

async function openSession(url: string, path: string, json: unknown): Promise<RemoteSession> {
  const server = { url: normaliseBaseUrl(url) }
  const { token, expiresAt, customer } = await sendJson(server, { method: 'POST', path, json })
  if (
    typeof token !== 'string' ||
    typeof expiresAt !== 'string' ||
    !isRecord(customer) ||
    typeof customer.id !== 'string' ||
    !customer.id ||
    typeof customer.name !== 'string' ||
    typeof customer.email !== 'string'
  ) {
    throw new RemoteError(200, 'The answer did not come from an Advantage server.')
  }
  return { ...server, token, expiresAt, customerId: customer.id, name: customer.name, email: customer.email }
}

export function signIn(url: string, email: string, password: string): Promise<RemoteSession> {
  return openSession(url, '/session', { email, password })
}

export function register(
  url: string,
  account: { name: string; email: string; password: string },
): Promise<RemoteSession> {
  return openSession(url, '/account', account)
}

export async function signOut(session: RemoteSession): Promise<void> {
  await send(session, { method: 'DELETE', path: '/session' })
}

export async function changePassword(
  session: RemoteSession,
  currentPassword: string,
  password: string,
): Promise<void> {
  await send(session, { method: 'PUT', path: '/account/password', json: { currentPassword, password } })
}

export async function fetchState(session: RemoteSession): Promise<AppState> {
  const { state } = await sendJson(session, { method: 'GET', path: '/state' })
  if (!isRecord(state)) {
    throw new RemoteError(200, 'The answer did not come from an Advantage server.')
  }
  return coerceState(state)
}

/** Prices a mid-term policy change using the server's own tariff and clock. */
export async function previewPolicyAdjustment(
  session: RemoteSession,
  policyNumber: string,
  change: PolicyAdjustment,
): Promise<AdjustmentPreview> {
  const { preview } = await sendJson(session, {
    method: 'POST',
    path: `/policies/${encodeURIComponent(policyNumber)}/adjustments/preview`,
    json: change,
  })
  if (!isRecord(preview) || typeof preview.amount !== 'number') {
    throw new RemoteError(200, 'The answer did not come from an Advantage server.')
  }
  return preview as unknown as AdjustmentPreview
}

export interface CancellationPreview {
  balance: number
  refund: number
  claimMade: boolean
  previewedAt: string
}

export async function previewPolicyCancellation(
  session: RemoteSession,
  policyNumber: string,
): Promise<CancellationPreview> {
  const { preview } = await sendJson(session, {
    method: 'POST',
    path: `/policies/${encodeURIComponent(policyNumber)}/cancel/preview`,
  })
  if (
    !isRecord(preview) ||
    typeof preview.balance !== 'number' ||
    typeof preview.refund !== 'number' ||
    typeof preview.claimMade !== 'boolean' ||
    typeof preview.previewedAt !== 'string'
  ) {
    throw new RemoteError(200, 'The answer did not come from an Advantage server.')
  }
  return preview as unknown as CancellationPreview
}

export async function previewPolicyRenewal(
  session: RemoteSession,
  policyNumber: string,
): Promise<PolicyRenewalPreview> {
  const { preview } = await sendJson(session, {
    method: 'POST',
    path: `/policies/${encodeURIComponent(policyNumber)}/renew/preview`,
  })
  if (!isRecord(preview)) {
    throw new RemoteError(200, 'The answer did not come from an Advantage server.')
  }
  const premium = preview.premium
  const terms = preview.terms
  if (!isRecord(premium) || !isRecord(terms)) {
    throw new RemoteError(200, 'The answer did not come from an Advantage server.')
  }
  const holder = terms.holder
  const coverageIds = terms.coverageIds
  const riskAnswers = terms.riskAnswers
  const additionalPeople = terms.additionalPeople
  const validAdditionalPeople =
    additionalPeople === undefined ||
    (Array.isArray(additionalPeople) &&
      additionalPeople.every(
        (person) =>
          isRecord(person) &&
          typeof person.fullName === 'string' &&
          typeof person.dateOfBirth === 'string',
      ))
  if (
    typeof premium.base !== 'number' ||
    typeof premium.riskAdjustment !== 'number' ||
    typeof premium.coverageAdditions !== 'number' ||
    typeof premium.excessAdjustment !== 'number' ||
    typeof premium.loyaltyDiscount !== 'number' ||
    typeof premium.netPremium !== 'number' ||
    typeof premium.tax !== 'number' ||
    typeof premium.total !== 'number' ||
    typeof premium.monthly !== 'number' ||
    typeof preview.previewedAt !== 'string' ||
    typeof preview.lapsed !== 'boolean' ||
    typeof preview.startDate !== 'string' ||
    typeof preview.endDate !== 'string' ||
    (preview.paymentFrequency !== 'annual' && preview.paymentFrequency !== 'monthly') ||
    typeof terms.productId !== 'string' ||
    !isRecord(holder) ||
    typeof holder.fullName !== 'string' ||
    typeof holder.email !== 'string' ||
    typeof holder.dateOfBirth !== 'string' ||
    typeof holder.postcode !== 'string' ||
    typeof terms.sumInsured !== 'number' ||
    typeof terms.excess !== 'number' ||
    !Array.isArray(coverageIds) ||
    !coverageIds.every((id: unknown) => typeof id === 'string') ||
    !isRecord(riskAnswers) ||
    !validAdditionalPeople
  ) {
    throw new RemoteError(200, 'The answer did not come from an Advantage server.')
  }
  return preview as unknown as PolicyRenewalPreview
}

/**
 * The request that makes a change on the server, or undefined for changes only an operator makes.
 * `policyNumber` finds the number the server gave a policy, which can differ from the one shown
 * here before the server answered.
 */
export function requestForAction(
  action: AppAction,
  policyNumber: (policyId: string) => string,
): RemoteRequest | undefined {
  const policyPath = (id: string, rest: string) =>
    `/policies/${encodeURIComponent(policyNumber(id))}/${rest}`
  switch (action.type) {
    case 'quote/created':
      return { method: 'POST', path: '/quotes', json: { ...action.input, id: action.id } }
    case 'quote/accepted': {
      const { id, frequency, paymentMethod } = action
      return {
        method: 'POST',
        path: `/quotes/${encodeURIComponent(action.quoteId)}/accept`,
        json: { id, frequency, paymentMethod },
      }
    }
    case 'quote/discarded':
      return { method: 'DELETE', path: `/quotes/${encodeURIComponent(action.quoteId)}` }
    case 'policy/cancelled':
      return {
        method: 'POST',
        path: policyPath(action.policyId, 'cancel'),
        json: { agreedBalance: action.agreedBalance },
      }
    case 'policy/renewed':
      return {
        method: 'POST',
        path: policyPath(action.policyId, 'renew'),
        json: { agreedPremium: action.agreedPremium },
      }
    case 'policy/adjusted':
      return {
        method: 'POST',
        path: policyPath(action.policyId, 'adjustments'),
        json: {
          ...action.change,
          id: action.id,
          ...(action.agreedPreview === undefined ? {} : { agreedPreview: action.agreedPreview }),
        },
      }
    case 'policy/payment-method-set':
      return {
        method: 'PUT',
        path: policyPath(action.policyId, 'payment-method'),
        json: action.method,
      }
    case 'payment/made':
      return {
        method: 'POST',
        path: policyPath(action.policyId, 'payments'),
        json: { instalmentId: action.instalmentId },
      }
    case 'notifications/dismissed':
      return { method: 'POST', path: '/notifications/dismiss', json: { ids: action.ids } }
    case 'claim/created':
      return { method: 'POST', path: '/claims', json: { ...action.input, id: action.id } }
    default:
      return undefined
  }
}

export async function sendAction(session: RemoteSession, request: RemoteRequest): Promise<void> {
  await send(session, request)
}

function evidencePath(claimId: string, attachmentId: string): string {
  return `/claims/${encodeURIComponent(claimId)}/evidence/${encodeURIComponent(attachmentId)}`
}

export async function uploadEvidence(
  session: RemoteSession,
  claimId: string,
  attachmentId: string,
  file: Blob,
): Promise<void> {
  await send(session, { method: 'PUT', path: evidencePath(claimId, attachmentId), file })
}

export async function discardEvidence(
  session: RemoteSession,
  claimId: string,
  attachmentId: string,
): Promise<void> {
  await send(session, { method: 'DELETE', path: evidencePath(claimId, attachmentId) })
}

/** Resolves to null when the server does not hold the file. */
export async function downloadEvidence(
  session: RemoteSession,
  claimId: string,
  { id, type }: ClaimAttachment,
): Promise<Blob | null> {
  if (!id) {
    return null
  }
  try {
    const response = await send(session, { method: 'GET', path: evidencePath(claimId, id), transfer: true })
    return new Blob([await response.arrayBuffer()], { type })
  } catch (error) {
    if (error instanceof RemoteError && error.status === 404) {
      return null
    }
    throw error
  }
}
