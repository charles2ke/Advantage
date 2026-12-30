import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearEvidence,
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

  it('deletes files that no claim refers to', async () => {
    await saveEvidence('a', photo, null)
    await saveEvidence('b', photo, null)
    await keepOnlyEvidence(['b'])
    expect(await readEvidence('a', '', null)).toBeNull()
    expect(await readEvidence('b', '', null)).not.toBeNull()
  })
})
