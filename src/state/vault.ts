import { coerceState, type AppState } from './storage'

/**
 * Encrypted storage for an account.
 *
 * All quotes, policies, claims and settings are encrypted with AES-256-GCM
 * under a random data key. The data key is never stored in the clear: it is
 * kept wrapped (encrypted) once with a key derived from the account password
 * (PBKDF2, SHA-256), once with a random recovery key shown to the customer
 * (HKDF, SHA-256) and once for each passkey with a key derived from the
 * passkey's PRF output (HKDF, SHA-256). Without one of these the stored data
 * cannot be read.
 *
 * Changing the password or using the recovery key wraps the same data key
 * again; the data is not encrypted afresh. The replaced wrapping is deleted,
 * but a copy of it made earlier would still open with its old secret.
 */

export const ACCOUNT_KEY = 'advantage.account.v1'
export const VAULT_KEY = 'advantage.vault.v1'
/** OWASP's recommended work factor for PBKDF2 with SHA-256. */
export const PASSWORD_ITERATIONS = 600_000
export const MIN_PASSWORD_LENGTH = 12

const VAULT_VERSION = 1
const PASSKEY_INFO = 'advantage passkey data key'
const RECOVERY_INFO = 'advantage recovery data key'
/** 160 random bits, which need no slow key derivation to resist guessing. */
const RECOVERY_BYTES = 20
/** Crockford's base 32, which leaves out letters that look like digits. */
const RECOVERY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** A key or record encrypted with AES-GCM, as base64 text. */
interface Sealed {
  iv: string
  data: string
}

export interface StoredPasskey {
  /** The credential ID, base64url encoded as WebAuthn expects. */
  id: string
  label: string
  createdAt: string
  /** Input to the passkey's PRF, which turns it into this passkey's secret. */
  salt: string
  /** The data key, wrapped with the key derived from the PRF output. */
  key: Sealed
}

export interface Account {
  version: 1
  name: string
  createdAt: string
  password: { salt: string; iterations: number; key: Sealed }
  passkeys: StoredPasskey[]
  /** The data key, wrapped with the one-time recovery key. Older accounts have none. */
  recovery?: { createdAt: string; key: Sealed }
  /** Present while claim files still need encryption; retained so interrupted migration is visible. */
  evidenceEncryptionPending?: true
}

export class VaultError extends Error {}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function subtle(): SubtleCrypto {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new VaultError('This browser cannot encrypt data. Open the platform over https.')
  }
  return crypto.subtle
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length))
}

function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  let binary = ''
  for (const byte of new Uint8Array(bytes)) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

export function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/')
  return fromBase64(base64 + '='.repeat((4 - (base64.length % 4)) % 4))
}

async function passwordKey(password: string, salt: string, iterations: number): Promise<CryptoKey> {
  const material = await subtle().importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveKey',
  ])
  return subtle().deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromBase64(salt), iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey'],
  )
}

async function secretKey(secret: BufferSource, info: string): Promise<CryptoKey> {
  const material = await subtle().importKey('raw', secret, 'HKDF', false, ['deriveKey'])
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode(info) },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey'],
  )
}

async function seal(dataKey: CryptoKey, wrappingKey: CryptoKey): Promise<Sealed> {
  const iv = randomBytes(12)
  const data = await subtle().wrapKey('raw', dataKey, wrappingKey, { name: 'AES-GCM', iv })
  return { iv: toBase64(iv), data: toBase64(data) }
}

/** The data key, or null when the wrapping key is wrong. */
async function unseal(sealed: Sealed, wrappingKey: CryptoKey): Promise<CryptoKey | null> {
  try {
    return await subtle().unwrapKey(
      'raw',
      fromBase64(sealed.data),
      wrappingKey,
      { name: 'AES-GCM', iv: fromBase64(sealed.iv) },
      'AES-GCM',
      // Kept extractable in memory only, so that it can be wrapped for a new passkey.
      true,
      ['encrypt', 'decrypt'],
    )
  } catch {
    return null
  }
}

/** Problems with a newly chosen password. */
export function newPasswordProblems(password: string, confirmation: string): string[] {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return [`Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.`]
  }
  return password === confirmation ? [] : ['The passwords do not match.']
}

export function passwordProblems(name: string, password: string, confirmation: string): string[] {
  return [
    ...(name.trim() ? [] : ['Enter your name.']),
    ...newPasswordProblems(password, confirmation),
  ]
}

async function sealWithPassword(
  dataKey: CryptoKey,
  password: string,
  iterations: number,
): Promise<Account['password']> {
  const salt = toBase64(randomBytes(16))
  return { salt, iterations, key: await seal(dataKey, await passwordKey(password, salt, iterations)) }
}

/** Writes 5 bits per character, in groups of four that are easy to copy by hand. */
function formatRecoveryKey(bytes: Uint8Array): string {
  let text = ''
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      text += RECOVERY_ALPHABET[(value >> bits) & 31]
    }
    value &= (1 << bits) - 1
  }
  return (text.match(/.{4}/g) as string[]).join('-')
}

/** The bytes of a typed recovery key, or null when it is not one. */
function parseRecoveryKey(text: string): Uint8Array<ArrayBuffer> | null {
  const characters = text
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
  if (characters.length !== (RECOVERY_BYTES * 8) / 5) {
    return null
  }
  const bytes = new Uint8Array(RECOVERY_BYTES)
  let bits = 0
  let value = 0
  let index = 0
  for (const character of characters) {
    const digit = RECOVERY_ALPHABET.indexOf(character)
    if (digit < 0) {
      return null
    }
    value = (value << 5) | digit
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes[index] = (value >> bits) & 255
      index += 1
      value &= (1 << bits) - 1
    }
  }
  return bytes
}

/** The account with a fresh recovery key, which replaces any earlier one. */
export async function issueRecoveryKey(
  account: Account,
  dataKey: CryptoKey,
  now: Date = new Date(),
): Promise<{ account: Account; recoveryKey: string }> {
  const secret = randomBytes(RECOVERY_BYTES)
  const key = await seal(dataKey, await secretKey(secret, RECOVERY_INFO))
  return {
    account: { ...account, recovery: { createdAt: now.toISOString(), key } },
    recoveryKey: formatRecoveryKey(secret),
  }
}

/** The data key, or null when the recovery key is wrong or has been used or replaced. */
export async function unlockWithRecoveryKey(
  account: Account,
  recoveryKey: string,
): Promise<CryptoKey | null> {
  const secret = parseRecoveryKey(recoveryKey)
  if (!secret || !account.recovery) {
    return null
  }
  return unseal(account.recovery.key, await secretKey(secret, RECOVERY_INFO))
}

/** The account with its data key wrapped for a new password instead of the old one. */
export async function changePassword(
  account: Account,
  dataKey: CryptoKey,
  password: string,
  iterations: number = PASSWORD_ITERATIONS,
): Promise<Account> {
  return { ...account, password: await sealWithPassword(dataKey, password, iterations) }
}

/** A new account with a fresh data key, protected by the password. */
export async function createAccount(
  name: string,
  password: string,
  now: Date = new Date(),
  iterations: number = PASSWORD_ITERATIONS,
): Promise<{ account: Account; dataKey: CryptoKey; recoveryKey: string }> {
  const dataKey = await subtle().generateKey({ name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ])
  const account: Account = {
    version: 1,
    name: name.trim(),
    createdAt: now.toISOString(),
    password: await sealWithPassword(dataKey, password, iterations),
    passkeys: [],
  }
  return { ...(await issueRecoveryKey(account, dataKey, now)), dataKey }
}

/** The data key, or null when the password is wrong. */
export async function unlockWithPassword(
  account: Account,
  password: string,
): Promise<CryptoKey | null> {
  const { salt, iterations, key } = account.password
  return unseal(key, await passwordKey(password, salt, iterations))
}

/** Encrypts the whole state for storage. */
export async function encryptState(state: AppState, dataKey: CryptoKey): Promise<string> {
  const iv = randomBytes(12)
  const data = await subtle().encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(VAULT_KEY) },
    dataKey,
    encoder.encode(JSON.stringify(state)),
  )
  return JSON.stringify({ version: VAULT_VERSION, iv: toBase64(iv), data: toBase64(data) })
}

/** Decrypts stored state, checking every record as unencrypted data is checked. */
export async function decryptState(text: string, dataKey: CryptoKey): Promise<AppState> {
  try {
    const sealed: unknown = JSON.parse(text)
    if (!isSealed(sealed) || (sealed as { version?: unknown }).version !== VAULT_VERSION) {
      throw new Error('Unknown format')
    }
    const plain = await subtle().decrypt(
      { name: 'AES-GCM', iv: fromBase64(sealed.iv), additionalData: encoder.encode(VAULT_KEY) },
      dataKey,
      fromBase64(sealed.data),
    )
    return coerceState(JSON.parse(decoder.decode(plain)))
  } catch {
    throw new VaultError('The encrypted data could not be read.')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isSealed(value: unknown): value is Sealed {
  return isRecord(value) && typeof value.iv === 'string' && typeof value.data === 'string'
}

function isStoredPasskey(value: unknown): value is StoredPasskey {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.label === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.salt === 'string' &&
    isSealed(value.key)
  )
}

export function isAccount(value: unknown): value is Account {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.name === 'string' &&
    typeof value.createdAt === 'string' &&
    isRecord(value.password) &&
    typeof value.password.salt === 'string' &&
    typeof value.password.iterations === 'number' &&
    Number.isSafeInteger(value.password.iterations) &&
    value.password.iterations > 0 &&
    isSealed(value.password.key) &&
    Array.isArray(value.passkeys) &&
    value.passkeys.every(isStoredPasskey) &&
    (value.evidenceEncryptionPending === undefined || value.evidenceEncryptionPending === true) &&
    (value.recovery === undefined ||
      (isRecord(value.recovery) &&
        typeof value.recovery.createdAt === 'string' &&
        isSealed(value.recovery.key)))
  )
}

/** The account kept in this browser, if one has been created. */
export function loadAccount(storage: Storage | undefined): Account | null {
  try {
    const raw = storage?.getItem(ACCOUNT_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    return isAccount(parsed) ? parsed : null
  } catch {
    return null
  }
}

/* Passkeys (WebAuthn with the PRF extension) */

export function isPasskeySupported(): boolean {
  return (
    typeof PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.credentials?.create === 'function'
  )
}

function passkeyFailure(error: unknown): VaultError {
  if (error instanceof VaultError) {
    return error
  }
  if (error instanceof DOMException && error.name === 'NotAllowedError') {
    return new VaultError('The passkey request was cancelled or timed out.')
  }
  if (error instanceof DOMException && error.name === 'InvalidStateError') {
    return new VaultError('This passkey is already added to the account.')
  }
  return new VaultError('The passkey could not be used. Try again or use your password.')
}

const PRF_UNSUPPORTED =
  'This passkey cannot unlock encrypted data, because it does not support the WebAuthn PRF ' +
  'extension. Try a different passkey provider or keep using your password.'

function prfResult(credential: PublicKeyCredential): BufferSource | undefined {
  return credential.getClientExtensionResults().prf?.results?.first
}

/** Asks for one of the given passkeys and returns it with its PRF output. */
async function evaluatePasskeys(
  credentials: CredentialsContainer,
  passkeys: Pick<StoredPasskey, 'id' | 'salt'>[],
): Promise<{ id: string; secret: BufferSource }> {
  const credential = (await credentials.get({
    publicKey: {
      challenge: randomBytes(32),
      allowCredentials: passkeys.map((passkey) => ({
        type: 'public-key',
        id: fromBase64Url(passkey.id),
      })),
      userVerification: 'required',
      extensions: {
        prf: {
          evalByCredential: Object.fromEntries(
            passkeys.map((passkey) => [passkey.id, { first: fromBase64(passkey.salt) }]),
          ),
        },
      },
    },
  })) as PublicKeyCredential | null
  if (!credential) {
    throw new VaultError('No passkey was chosen.')
  }
  const secret = prfResult(credential)
  if (!secret) {
    throw new VaultError(PRF_UNSUPPORTED)
  }
  return { id: toBase64Url(credential.rawId), secret }
}

/** Creates a passkey and returns the account with the data key wrapped for it. */
export async function addPasskey(
  account: Account,
  dataKey: CryptoKey,
  options: { credentials: CredentialsContainer; rpName: string; label: string; now?: Date },
): Promise<Account> {
  try {
    const salt = toBase64(randomBytes(32))
    const credential = (await options.credentials.create({
      publicKey: {
        rp: { name: options.rpName },
        user: { id: randomBytes(16), name: account.name, displayName: account.name },
        challenge: randomBytes(32),
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        excludeCredentials: account.passkeys.map((passkey) => ({
          type: 'public-key',
          id: fromBase64Url(passkey.id),
        })),
        extensions: { prf: { eval: { first: fromBase64(salt) } } },
      },
    })) as PublicKeyCredential | null
    if (!credential) {
      throw new VaultError('No passkey was created.')
    }
    const id = toBase64Url(credential.rawId)
    const prf = credential.getClientExtensionResults().prf
    if (prf?.enabled === false) {
      throw new VaultError(PRF_UNSUPPORTED)
    }
    // Some authenticators only return the PRF output when the passkey is used.
    const secret = prfResult(credential) ?? (await evaluatePasskeys(options.credentials, [{ id, salt }])).secret
    const passkey: StoredPasskey = {
      id,
      label: options.label,
      createdAt: (options.now ?? new Date()).toISOString(),
      salt,
      key: await seal(dataKey, await secretKey(secret, PASSKEY_INFO)),
    }
    return { ...account, passkeys: [...account.passkeys, passkey] }
  } catch (error) {
    throw passkeyFailure(error)
  }
}

/** Uses one of the account's passkeys to recover the data key. */
export async function unlockWithPasskey(
  account: Account,
  credentials: CredentialsContainer,
): Promise<CryptoKey> {
  try {
    const { id, secret } = await evaluatePasskeys(credentials, account.passkeys)
    const passkey = account.passkeys.find((candidate) => candidate.id === id)
    const dataKey = passkey ? await unseal(passkey.key, await secretKey(secret, PASSKEY_INFO)) : null
    if (!dataKey) {
      throw new VaultError('This passkey does not belong to this account.')
    }
    return dataKey
  } catch (error) {
    throw passkeyFailure(error)
  }
}
