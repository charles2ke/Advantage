/**
 * The photos and documents added to claims, kept in IndexedDB because they are
 * too large for local storage. With an account each file is encrypted with the
 * account's data key; the name and type stay with the claim, which is encrypted
 * too.
 */

const DATABASE = 'advantage.evidence.v1'
const STORE = 'files'
const DELETED_ACCOUNTS = 'deletedAccounts'

interface StoredFile {
  id: string
  /** Set when the data is encrypted. */
  iv?: Uint8Array<ArrayBuffer>
  data: ArrayBuffer
}

export class EvidenceError extends Error {}

const encoder = new TextEncoder()

export function isEvidenceSupported(): boolean {
  return typeof indexedDB !== 'undefined'
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!isEvidenceSupported()) {
      reject(new EvidenceError('This browser cannot keep files.'))
      return
    }
    const request = indexedDB.open(DATABASE, 2)
    let blocked = false
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE, { keyPath: 'id' })
      }
      request.result.createObjectStore(DELETED_ACCOUNTS)
    }
    request.onsuccess = () => {
      if (blocked) request.result.close()
      else resolve(request.result)
    }
    request.onerror = () => reject(request.error)
    request.onblocked = () => {
      blocked = true
      reject(new EvidenceError('The stored files are in use by another tab.'))
    }
  })
}

/** Runs one transaction and resolves with its result once it has been saved. */
async function run<T>(
  mode: IDBTransactionMode,
  work: (
    store: IDBObjectStore,
    done: (value: T) => void,
    fail: (reason?: unknown) => void,
    deletedAccounts: IDBObjectStore,
  ) => void,
): Promise<T | undefined> {
  const database = await open()
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction([STORE, DELETED_ACCOUNTS], mode)
      let result: T | undefined
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = () => reject(transaction.error)
      transaction.onerror = () => reject(transaction.error)
      work(
        transaction.objectStore(STORE),
        (value) => {
          result = value
        },
        reject,
        transaction.objectStore(DELETED_ACCOUNTS),
      )
    })
  } finally {
    database.close()
  }
}

async function encrypt(id: string, data: ArrayBuffer, key: CryptoKey): Promise<StoredFile> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const algorithm = { name: 'AES-GCM', iv, additionalData: encoder.encode(id) }
  return { id, iv, data: await crypto.subtle.encrypt(algorithm, key, data) }
}

function load(id: string): Promise<StoredFile | undefined> {
  return run<StoredFile | undefined>('readonly', (store, done) => {
    const request = store.get(id)
    request.onsuccess = () => done(request.result as StoredFile | undefined)
  })
}

function storedIds(): Promise<string[] | undefined> {
  return run<string[]>('readonly', (store, done) => {
    const request = store.getAllKeys()
    request.onsuccess = () => done(request.result as string[])
  })
}

/** Keeps a file, encrypted when there is a key. */
export async function saveEvidence(
  id: string,
  file: Blob,
  key: CryptoKey | null,
  isCurrent?: () => boolean,
  accountId?: string,
): Promise<void> {
  const data = await file.arrayBuffer()
  const stored: StoredFile = key ? await encrypt(id, data, key) : { id, data }
  await run('readwrite', (store, _done, fail, deletedAccounts) => {
    const put = () => {
      if (isCurrent && !isCurrent()) {
        fail(new EvidenceError('The account changed before this file could be kept.'))
        return
      }
      store.put(stored)
    }
    if (!accountId) {
      put()
      return
    }
    const request = deletedAccounts.get(accountId)
    request.onsuccess = () => {
      if (request.result) {
        fail(new EvidenceError('The account changed before this file could be kept.'))
      } else {
        put()
      }
    }
  })
}

/** The file, or null when it is not kept in this browser. */
export async function readEvidence(
  id: string,
  type: string,
  key: CryptoKey | null,
): Promise<Blob | null> {
  const stored = await load(id)
  if (!stored) {
    return null
  }
  if (!stored.iv) {
    return new Blob([stored.data], { type })
  }
  if (!key) {
    throw new EvidenceError('Unlock your data to open this file.')
  }
  try {
    const algorithm = { name: 'AES-GCM', iv: stored.iv, additionalData: encoder.encode(id) }
    return new Blob([await crypto.subtle.decrypt(algorithm, key, stored.data)], { type })
  } catch {
    throw new EvidenceError('This file could not be decrypted.')
  }
}

/** Encrypts every file that is not encrypted yet. Safe to run again after an interruption. */
export async function encryptAllEvidence(key: CryptoKey, isCurrent?: () => boolean): Promise<boolean> {
  for (const id of (await storedIds()) ?? []) {
    if (isCurrent && !isCurrent()) {
      return false
    }
    const stored = await load(id)
    if (!stored || stored.iv) {
      continue
    }
    const encrypted = await encrypt(id, stored.data, key)
    await run('readwrite', (store) => {
      if (isCurrent && !isCurrent()) {
        return
      }
      // The file may have been deleted or encrypted by another tab in the meantime.
      const request = store.get(id)
      request.onsuccess = () => {
        if (request.result && !(request.result as StoredFile).iv) {
          store.put(encrypted)
        }
      }
    })
  }
  return !isCurrent || isCurrent()
}

/** Deletes the files whose ids are not listed, such as those of claims that are gone. */
export async function keepOnlyEvidence(ids: Iterable<string>): Promise<void> {
  const kept = new Set(ids)
  await run('readwrite', (store) => {
    const request = store.getAllKeys()
    request.onsuccess = () => {
      for (const id of request.result as string[]) {
        if (!kept.has(id)) {
          store.delete(id)
        }
      }
    }
  })
}

export async function clearEvidence(): Promise<void> {
  await run('readwrite', (store) => store.clear())
}

export async function clearAccountEvidence(accountId: string): Promise<void> {
  await run('readwrite', (store, _done, _fail, deletedAccounts) => {
    deletedAccounts.put(true, accountId)
    store.clear()
  })
}
