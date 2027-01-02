import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearEvidence,
  clearAccountEvidence,
  encryptAllEvidence,
  keepOnlyEvidence,
  readEvidence,
  saveEvidence,
} from '../src/state/evidence'

function newKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
}

const photo = new Blob(['photo of the damage'], { type: 'image/jpeg' })

async function rawText(id: string): Promise<string> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('advantage.evidence.v1')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const stored = await new Promise<{ data: ArrayBuffer }>((resolve, reject) => {
    const request = database.transaction('files').objectStore('files').get(id)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  database.close()
  return new TextDecoder().decode(stored.data)
}

describe('evidence files', () => {
  beforeEach(clearEvidence)

  it('preserves existing files when upgrading the evidence database', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    try {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('advantage.evidence.v1', 1)
        request.onupgradeneeded = () => request.result.createObjectStore('files', { keyPath: 'id' })
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction('files', 'readwrite')
        transaction.objectStore('files').put({ id: 'legacy', data: new TextEncoder().encode('legacy').buffer })
        transaction.oncomplete = () => resolve()
        transaction.onabort = () => reject(transaction.error)
      })
      database.close()
      expect(await (await readEvidence('legacy', '', null))?.text()).toBe('legacy')
      await clearAccountEvidence('old-account')
      await expect(saveEvidence('late', photo, null, () => true, 'old-account')).rejects.toThrow('account changed')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps a file and gives it back with its type', async () => {
    await saveEvidence('a', photo, null)
    const read = await readEvidence('a', 'image/jpeg', null)
    expect(read?.type).toBe('image/jpeg')
    expect(await read?.text()).toBe('photo of the damage')
    expect(await readEvidence('missing', '', null)).toBeNull()
  })

  it('encrypts files with the account key, and only that key opens them', async () => {
    const key = await newKey()
    await saveEvidence('a', photo, key)
    expect(await rawText('a')).not.toContain('damage')
    expect(await (await readEvidence('a', '', key))?.text()).toBe('photo of the damage')
    await expect(readEvidence('a', '', null)).rejects.toThrow('Unlock your data')
    await expect(readEvidence('a', '', await newKey())).rejects.toThrow('could not be decrypted')
  })

  it('encrypts files kept before the account was created', async () => {
    const key = await newKey()
    await saveEvidence('a', photo, null)
    await encryptAllEvidence(key)
    expect(await rawText('a')).not.toContain('damage')
    // Running it again must not encrypt the file twice.
    await encryptAllEvidence(key)
    expect(await (await readEvidence('a', '', key))?.text()).toBe('photo of the damage')
  })

  it('does not save or encrypt files after the account key is no longer current', async () => {
    const key = await newKey()
    await expect(saveEvidence('stale', photo, key, () => false)).rejects.toThrow(
      'account changed',
    )
    await saveEvidence('plain', photo, null)
    await encryptAllEvidence(key, () => false)

    expect(await readEvidence('stale', '', null)).toBeNull()
    expect(await (await readEvidence('plain', '', null))?.text()).toBe('photo of the damage')
  })

  it('rejects a stale account write that finishes preparing after deletion', async () => {
    let release!: (data: ArrayBuffer) => void
    const file = new Blob(['private'])
    file.arrayBuffer = () => new Promise((resolve) => { release = resolve })
    const writing = saveEvidence('late', file, null, () => true, 'deleted-account')
    await clearAccountEvidence('deleted-account')
    release(new TextEncoder().encode('private').buffer)
    await expect(writing).rejects.toThrow('account changed')
    expect(await readEvidence('late', '', null)).toBeNull()
    await clearEvidence()
    await expect(saveEvidence('late', photo, null, () => true, 'deleted-account')).rejects.toThrow('account changed')
    await saveEvidence('new', photo, null, () => true, 'new-account')
    expect(await (await readEvidence('new', '', null))?.text()).toBe('photo of the damage')
  })

  it('rejects a write queued behind account deletion before deletion commits', async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('advantage.evidence.v1')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const blocker = database.transaction(['files', 'deletedAccounts'], 'readwrite')
    let release = false
    const keepOpen = () => {
      const request = blocker.objectStore('files').get('blocker')
      request.onsuccess = () => { if (!release) keepOpen() }
    }
    keepOpen()
    let signalDeletion!: () => void
    let signalWrite!: () => void
    const deletionQueued = new Promise<void>((resolve) => { signalDeletion = resolve })
    const writeQueued = new Promise<void>((resolve) => { signalWrite = resolve })
    const transaction = IDBDatabase.prototype.transaction
    let queued = 0
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (...args) {
      const result = transaction.apply(this, args)
      if (args[1] === 'readwrite') {
        queued += 1
        if (queued === 1) signalDeletion()
        if (queued === 2) signalWrite()
      }
      return result
    })
    try {
      const deletion = clearAccountEvidence('queued-account')
      await deletionQueued
      const writing = saveEvidence('queued', photo, null, () => true, 'queued-account')
      await writeQueued
      release = true
      await deletion
      await expect(writing).rejects.toThrow('account changed')
      expect(await readEvidence('queued', '', null)).toBeNull()
    } finally {
      release = true
      spy.mockRestore()
      database.close()
    }
  })

  it('deletes files that no claim refers to', async () => {
    await saveEvidence('a', photo, null)
    await saveEvidence('b', photo, null)
    await keepOnlyEvidence(['b'])
    expect(await readEvidence('a', '', null)).toBeNull()
    expect(await readEvidence('b', '', null)).not.toBeNull()
  })
})
