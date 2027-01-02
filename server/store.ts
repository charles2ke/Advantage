import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { coerceState, emptyState, type AppState } from '../src/state/storage'

/** One set of records that belong together: the operator's own, or a customer's. */
export type Book = Pick<AppState, 'quotes' | 'policies' | 'claims' | 'dismissedNotifications'> & {
  /** Reminders already emailed. */
  notified?: string[]
}

export interface Session {
  /** The token itself is never kept. */
  tokenHash: string
  expiresAt: string
}

export interface Customer extends Book {
  id: string
  name: string
  /** Lower case, and unique. */
  email: string
  passwordHash: string
  createdAt: string
  sessions: Session[]
  sequences: AppState['sequences']
}

/**
 * Everything the server keeps. The records at the top level are the operator's,
 * which is where files written before there were customers have them. Settings
 * and reference numbers are shared by every book.
 */
export interface ServerState extends AppState {
  notified?: string[]
  customers?: Customer[]
}

/** Where the server keeps the platform state between restarts. */
export interface StateStore {
  load(): Promise<ServerState>
  save(state: ServerState): Promise<void>
}

function referenceNumber(reference: string): number {
  const match = /(\d+$)/.exec(reference)
  const value = match ? Number(match[1]) : 0
  return Number.isSafeInteger(value) ? value : 0
}

function safeSequence(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function highestReference<T>(
  highest: number,
  records: T[],
  getReference: (record: T) => string,
): number {
  return records.reduce(
    (current, record) => Math.max(current, referenceNumber(getReference(record))),
    highest,
  )
}

/** Raises the shared counters to the highest reference issued in any loaded book. */
function reconcileSequences(state: ServerState): ServerState {
  const books: Array<Pick<AppState, 'quotes' | 'policies' | 'claims' | 'sequences'>> = [
    state,
    ...(state.customers ?? []),
  ]
  const sequences = {
    quote: books.reduce(
      (highest, book) =>
        highestReference(
          Math.max(highest, safeSequence(book.sequences?.quote)),
          book.quotes,
          (quote) => quote.reference,
        ),
      0,
    ),
    policy: books.reduce(
      (highest, book) =>
        highestReference(
          Math.max(highest, safeSequence(book.sequences?.policy)),
          book.policies,
          (policy) => policy.policyNumber,
        ),
      0,
    ),
    claim: books.reduce(
      (highest, book) =>
        highestReference(
          Math.max(highest, safeSequence(book.sequences?.claim)),
          book.claims,
          (claim) => claim.reference,
        ),
      0,
    ),
  }
  return { ...state, sequences }
}

/** Keeps the state in memory only, for tests and throwaway instances. */
export function memoryStore(initial: ServerState = emptyState): StateStore & { saved: ServerState } {
  const store = {
    saved: reconcileSequences(initial),
    async load() {
      store.saved = reconcileSequences(store.saved)
      return store.saved
    },
    async save(state: ServerState) {
      store.saved = reconcileSequences(state)
    },
  }
  return store
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function hasValidRecords<T>(value: unknown, records: T[]): boolean {
  return value === undefined || (Array.isArray(value) && value.length === records.length)
}

function hasValidSequences(value: unknown): boolean {
  if (value === undefined) return true
  if (!isRecord(value)) return false
  return ['quote', 'policy', 'claim'].every((name) => {
    const counter = value[name]
    return counter === undefined || (typeof counter === 'number' && Number.isSafeInteger(counter) && counter >= 0)
  })
}

function hasValidBookCollections(value: Record<string, unknown>, state: AppState): boolean {
  return (
    hasValidRecords(value.quotes, state.quotes) &&
    hasValidRecords(value.policies, state.policies) &&
    hasValidRecords(value.claims, state.claims) &&
    (value.dismissedNotifications === undefined || isStringArray(value.dismissedNotifications)) &&
    hasValidSequences(value.sequences)
  )
}

function isSession(value: unknown): value is Session {
  return (
    isRecord(value) &&
    typeof value.tokenHash === 'string' &&
    typeof value.expiresAt === 'string'
  )
}

function isSessionArray(value: unknown): value is Session[] {
  return Array.isArray(value) && value.every(isSession)
}

function readCustomer(value: unknown): Customer | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const { id, name, email, passwordHash, createdAt } = value
  if (
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    typeof email !== 'string' ||
    typeof passwordHash !== 'string' ||
    typeof createdAt !== 'string'
  ) {
    return undefined
  }
  const state = coerceState(value)
  if (
    !hasValidBookCollections(value, state) ||
    (value.notified !== undefined && !isStringArray(value.notified)) ||
    (value.sessions !== undefined && !isSessionArray(value.sessions))
  ) {
    return undefined
  }
  const sessions = value.sessions === undefined ? [] : value.sessions
  return {
    id,
    name,
    email,
    passwordHash,
    createdAt,
    sessions,
    quotes: state.quotes,
    policies: state.policies,
    claims: state.claims,
    dismissedNotifications: state.dismissedNotifications,
    notified: value.notified === undefined ? [] : value.notified,
    sequences: state.sequences,
  }
}

/** Reads saved data, or returns undefined when a collection or record cannot be read. */
export function readServerState(value: Record<string, unknown>): ServerState | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  if (value.customers !== undefined && !Array.isArray(value.customers)) {
    return undefined
  }
  const state = coerceState(value)
  if (
    !hasValidBookCollections(value, state) ||
    (value.notified !== undefined && !isStringArray(value.notified))
  ) {
    return undefined
  }
  const customers = (Array.isArray(value.customers) ? value.customers : []).map(readCustomer)
  if (customers.includes(undefined)) {
    return undefined
  }
  return reconcileSequences({
    ...state,
    notified: value.notified === undefined ? [] : value.notified,
    customers: customers as Customer[],
  })
}

/**
 * Keeps the state in a JSON file. Each save writes a new file, flushes it to
 * disk and renames it over the old one, so a crash part way through a save
 * leaves the previous copy intact. The files are readable by the owner only.
 */
export function fileStore(path: string): StateStore {
  return {
    async load() {
      let raw: string
      try {
        raw = await readFile(path, 'utf8')
      } catch (error) {
        if (isMissing(error)) {
          return emptyState
        }
        throw error
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = undefined
      }
      const state = isRecord(parsed) ? readServerState(parsed) : undefined
      if (!state) {
        // Starting empty would overwrite the only copy of the data on the next save.
        throw new Error(`${path} cannot be read. Move it aside or restore it before starting the server.`)
      }
      return state
    },
    async save(state: ServerState) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const temporary = `${path}.${process.pid}.tmp`
      const file = await open(temporary, 'w', 0o600)
      try {
        await file.writeFile(JSON.stringify(state), 'utf8')
        await file.sync()
      } finally {
        await file.close()
      }
      try {
        await rename(temporary, path)
      } catch (error) {
        await rm(temporary, { force: true })
        throw error
      }
    },
  }
}
