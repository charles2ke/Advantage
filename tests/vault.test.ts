import { describe, expect, it, vi } from 'vitest'
import type { QuoteInput } from '../src/domain/types'
import { appReducer } from '../src/state/appReducer'
import { emptyState } from '../src/state/storage'
import {
  ACCOUNT_KEY,
  addPasskey,
  changePassword,
  createAccount,
  decryptState,
  encryptState,
  isAccount,
  issueRecoveryKey,
  loadAccount,
  passwordProblems,
  toBase64Url,
  unlockWithPasskey,
  unlockWithPassword,
  unlockWithRecoveryKey,
  VaultError,
} from '../src/state/vault'

// Few iterations keep the tests quick; the app uses PASSWORD_ITERATIONS.
const ITERATIONS = 1000

const quoteInput: QuoteInput = {
  productId: 'travel',
  applicant: {
    fullName: 'Sam Okafor',
    email: 'sam@example.com',
    dateOfBirth: '1990-04-04',
    postcode: 'EH1 1AA',
  },
  sumInsured: 5000,
  excess: 75,
  coverageIds: [],
  riskAnswers: { destination: 'europe', tripType: 'single' },
  existingPolicies: 0,
}

const state = appReducer(emptyState, {
  type: 'quote/created',
  id: 'q1',
  input: quoteInput,
  now: '2026-01-01T00:00:00.000Z',
})

/**
 * A stand-in authenticator: each credential has a fixed secret, and the PRF
 * output is an HMAC of the requested salt, as real authenticators compute it.
 */
function fakeAuthenticator(options: { prfOnCreate?: boolean; prf?: boolean } = {}) {
  const secrets = new Map<string, CryptoKey>()
  let next = 1

  async function prf(id: string, salt: BufferSource): Promise<ArrayBuffer> {
    return crypto.subtle.sign('HMAC', secrets.get(id)!, salt)
  }

  function credential(rawId: Uint8Array, results?: ArrayBuffer, enabled?: boolean) {
    return {
      rawId: rawId.buffer,
      getClientExtensionResults: () => ({
        prf:
          options.prf === false
            ? { enabled: false }
            : { enabled, ...(results ? { results: { first: results } } : {}) },
      }),
    }
  }

  const container = {
    create: vi.fn(async ({ publicKey }: CredentialCreationOptions) => {
      const rawId = new Uint8Array([next, next, next])
      next += 1
      const id = toBase64Url(rawId)
      secrets.set(
        id,
        await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
      )
      const salt = publicKey!.extensions!.prf!.eval!.first
      return credential(rawId, options.prfOnCreate ? await prf(id, salt) : undefined, true)
    }),
    get: vi.fn(async ({ publicKey }: CredentialRequestOptions) => {
      // The user picks the most recently created passkey that is allowed.
      const allowed = publicKey!.allowCredentials!.map((descriptor) =>
        toBase64Url(descriptor.id as Uint8Array),
      )
      const id = allowed.filter((candidate) => secrets.has(candidate)).at(-1)
      if (!id) {
        throw new DOMException('No passkey', 'NotAllowedError')
      }
      const salt = publicKey!.extensions!.prf!.evalByCredential![id].first
      const rawId = Uint8Array.from(atob(id.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
        c.charCodeAt(0),
      )
      return credential(rawId, options.prf === false ? undefined : await prf(id, salt))
    }),
  }
  return container as unknown as CredentialsContainer & typeof container
}

describe('passwords', () => {
  it('asks for a name and a long enough, confirmed password', () => {
    expect(passwordProblems('', 'short', 'short')).toEqual([
      'Enter your name.',
      'Choose a password of at least 12 characters.',
    ])
    expect(passwordProblems('Sam', 'correct horse battery', 'correct horse')).toEqual([
      'The passwords do not match.',
    ])
    expect(passwordProblems('Sam', 'correct horse battery', 'correct horse battery')).toEqual([])
  })

  it('unlocks the data key with the right password only', async () => {
    const { account, dataKey } = await createAccount(
      ' Sam ',
      'correct horse battery',
      new Date(),
      ITERATIONS,
    )
    const sealed = await encryptState(state, dataKey)

    expect(account.name).toBe('Sam')
    expect(isAccount(JSON.parse(JSON.stringify(account)))).toBe(true)
    expect(await unlockWithPassword(account, 'wrong password!!')).toBeNull()

    const unlocked = await unlockWithPassword(account, 'correct horse battery')
    expect(unlocked).not.toBeNull()
    expect(await decryptState(sealed, unlocked!)).toEqual(state)
  })
})

describe('changing the password', () => {
  it('unlocks the same data with the new password only', async () => {
    const { account, dataKey } = await createAccount('Sam', 'correct horse battery', new Date(), ITERATIONS)
    const sealed = await encryptState(state, dataKey)
    const changed = await changePassword(account, dataKey, 'a different password', ITERATIONS)

    expect(isAccount(JSON.parse(JSON.stringify(changed)))).toBe(true)
    expect(await unlockWithPassword(changed, 'correct horse battery')).toBeNull()
    const unlocked = await unlockWithPassword(changed, 'a different password')
    expect(await decryptState(sealed, unlocked!)).toEqual(state)

    // The old wrapping is gone, and its salt and key do not fit the new one either.
    expect(changed.password.salt).not.toBe(account.password.salt)
    expect(JSON.stringify(changed)).not.toContain(account.password.key.data)
    const mixed = { ...changed, password: { ...changed.password, key: account.password.key } }
    expect(await unlockWithPassword(mixed, 'a different password')).toBeNull()
  })

  it('leaves passkeys and the recovery key working', async () => {
    const authenticator = fakeAuthenticator()
    const created = await createAccount('Sam', 'correct horse battery', new Date(), ITERATIONS)
    const withPasskey = await addPasskey(created.account, created.dataKey, {
      credentials: authenticator,
      rpName: 'Advantage',
      label: 'Passkey 1',
    })
    const changed = await changePassword(withPasskey, created.dataKey, 'a different password', ITERATIONS)
    expect(await unlockWithPasskey(changed, authenticator)).toBeTruthy()
    expect(await unlockWithRecoveryKey(changed, created.recoveryKey)).not.toBeNull()
  })
})

describe('the recovery key', () => {
  it('is shown once, never stored, and unlocks the data however it is typed', async () => {
    const { account, dataKey, recoveryKey } = await createAccount(
      'Sam',
      'correct horse battery',
      new Date(),
      ITERATIONS,
    )
    const sealed = await encryptState(state, dataKey)

    expect(recoveryKey).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(JSON.stringify(account)).not.toContain(recoveryKey)
    expect(JSON.stringify(account)).not.toContain(recoveryKey.replace(/-/g, ''))
    const typed = recoveryKey.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l')
    const unlocked = await unlockWithRecoveryKey(account, typed)
    expect(await decryptState(sealed, unlocked!)).toEqual(state)
  })

  it('refuses wrong, malformed and replaced keys', async () => {
    const { account, dataKey, recoveryKey } = await createAccount(
      'Sam',
      'correct horse battery',
      new Date(),
      ITERATIONS,
    )
    const last = recoveryKey.endsWith('0') ? '1' : '0'
    expect(await unlockWithRecoveryKey(account, recoveryKey.slice(0, -1) + last)).toBeNull()
    expect(await unlockWithRecoveryKey(account, 'U'.repeat(32))).toBeNull()
    expect(await unlockWithRecoveryKey(account, '')).toBeNull()

    const replaced = await issueRecoveryKey(account, dataKey)
    expect(await unlockWithRecoveryKey(replaced.account, recoveryKey)).toBeNull()
    expect(await unlockWithRecoveryKey(replaced.account, replaced.recoveryKey)).not.toBeNull()
  })

  it('keeps accounts made before recovery keys valid', async () => {
    const { account, recoveryKey } = await createAccount('Sam', 'correct horse battery', new Date(), ITERATIONS)
    const { recovery, ...older } = account
    expect(recovery).toBeDefined()
    expect(isAccount(older)).toBe(true)
    expect(await unlockWithRecoveryKey(older, recoveryKey)).toBeNull()
    expect(isAccount({ ...account, recovery: { createdAt: 'x' } })).toBe(false)
  })
})

describe('encrypted state', () => {
  it('retains more than 500 dismissal IDs through encryption and decryption', async () => {
    const { dataKey } = await createAccount('Sam', 'correct horse battery', new Date(), ITERATIONS)
    const dismissedNotifications = Array.from({ length: 605 }, (_, index) => `payment-missed:p:${index}`)
    const sealed = await encryptState({ ...state, dismissedNotifications }, dataKey)
    expect((await decryptState(sealed, dataKey)).dismissedNotifications).toEqual(dismissedNotifications)
  })

  it('keeps nothing readable in what is stored', async () => {
    const { dataKey } = await createAccount('Sam', 'correct horse battery', new Date(), ITERATIONS)
    const sealed = await encryptState(state, dataKey)

    expect(sealed).not.toContain('Sam Okafor')
    expect(sealed).not.toContain('QT-TRAVEL')
    // A fresh IV every time, so equal data never looks equal when stored.
    expect(await encryptState(state, dataKey)).not.toBe(sealed)
  })

  it('refuses data that was changed or encrypted with another key', async () => {
    const { dataKey } = await createAccount('Sam', 'correct horse battery', new Date(), ITERATIONS)
    const other = await createAccount('Ana', 'another long password', new Date(), ITERATIONS)
    const sealed = JSON.parse(await encryptState(state, dataKey))
    const bytes = atob(sealed.data)
    const tampered = JSON.stringify({
      ...sealed,
      data: btoa(String.fromCharCode(bytes.charCodeAt(0) ^ 1) + bytes.slice(1)),
    })

    await expect(decryptState(tampered, dataKey)).rejects.toBeInstanceOf(VaultError)
    await expect(decryptState(JSON.stringify(sealed), other.dataKey)).rejects.toBeInstanceOf(
      VaultError,
    )
    await expect(decryptState('not json', dataKey)).rejects.toBeInstanceOf(VaultError)
  })

  it('reads only a valid account from storage', () => {
    localStorage.setItem(ACCOUNT_KEY, JSON.stringify({ version: 1, name: 'Sam' }))
    expect(loadAccount(localStorage)).toBeNull()
    localStorage.setItem(ACCOUNT_KEY, '{')
    expect(loadAccount(localStorage)).toBeNull()
    expect(loadAccount(undefined)).toBeNull()
  })
})

describe('passkeys', () => {
  it.each([true, false])(
    'unlock the data key with a passkey (PRF output on create: %s)',
    async (prfOnCreate) => {
      const authenticator = fakeAuthenticator({ prfOnCreate })
      const { account, dataKey } = await createAccount(
        'Sam',
        'correct horse battery',
        new Date(),
        ITERATIONS,
      )
      const sealed = await encryptState(state, dataKey)

      const withPasskey = await addPasskey(account, dataKey, {
        credentials: authenticator,
        rpName: 'Advantage',
        label: 'Passkey 1',
      })

      expect(withPasskey.passkeys).toHaveLength(1)
      expect(authenticator.get).toHaveBeenCalledTimes(prfOnCreate ? 0 : 1)
      const unlocked = await unlockWithPasskey(withPasskey, authenticator)
      expect(await decryptState(sealed, unlocked)).toEqual(state)
    },
  )

  it('explains when a passkey cannot unlock data', async () => {
    const { account, dataKey } = await createAccount(
      'Sam',
      'correct horse battery',
      new Date(),
      ITERATIONS,
    )

    await expect(
      addPasskey(account, dataKey, {
        credentials: fakeAuthenticator({ prf: false }),
        rpName: 'A',
        label: 'P',
      }),
    ).rejects.toThrow(/does not support the WebAuthn PRF extension/)

    const authenticator = fakeAuthenticator({ prfOnCreate: true })
    const withPasskey = await addPasskey(account, dataKey, {
      credentials: authenticator,
      rpName: 'A',
      label: 'P',
    })
    authenticator.get.mockRejectedValueOnce(new DOMException('Cancelled', 'NotAllowedError'))
    await expect(unlockWithPasskey(withPasskey, authenticator)).rejects.toThrow(
      /cancelled or timed out/,
    )

    // A passkey whose wrapped key belongs to a different account is refused.
    const other = await createAccount('Ana', 'another long password', new Date(), ITERATIONS)
    const swapped = {
      ...withPasskey,
      passkeys: [
        {
          ...withPasskey.passkeys[0],
          key: (
            await addPasskey(other.account, other.dataKey, {
              credentials: fakeAuthenticator({ prfOnCreate: true }),
              rpName: 'A',
              label: 'P',
            })
          ).passkeys[0].key,
        },
      ],
    }
    await expect(unlockWithPasskey(swapped, authenticator)).rejects.toThrow(/does not belong/)
  })
})
