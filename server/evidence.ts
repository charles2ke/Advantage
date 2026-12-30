import { createHash } from 'node:crypto'
import { link, mkdir, open, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Where the photos and documents sent with claims are kept. An object storage
 * service can be used by implementing these two methods.
 */
export interface EvidenceStore {
  /** Keeps a file, or returns false when there already is one under this key. */
  add(key: string, bytes: Buffer): Promise<boolean>
  read(key: string): Promise<Buffer | undefined>
  /** Reports whether a file exists without returning its bytes. */
  exists?(key: string): Promise<boolean>
  /** Removes a file and reports whether it was present. */
  remove(key: string): Promise<boolean>
}

/** Keeps the files in memory only, for tests and throwaway instances. */
export function memoryEvidenceStore(): EvidenceStore {
  const files = new Map<string, Buffer>()
  return {
    async add(key, bytes) {
      if (files.has(key)) {
        return false
      }
      files.set(key, bytes)
      return true
    },
    async read(key) {
      return files.get(key)
    },
    async exists(key) {
      return files.has(key)
    },
    async remove(key) {
      return files.delete(key)
    },
  }
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code
}

let writes = 0

/**
 * Keeps each file in a directory only the owner can read. File names are a hash
 * of the key, so nothing a customer sends can name a path.
 */
export function fileEvidenceStore(directory: string): EvidenceStore {
  const pathOf = (key: string) => join(directory, createHash('sha256').update(key).digest('hex'))
  return {
    async add(key, bytes) {
      const path = pathOf(key)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      writes += 1
      const temporary = `${path}.${process.pid}.${writes}.tmp`
      let created = false
      try {
        const file = await open(temporary, 'wx', 0o600)
        created = true
        try {
          await file.writeFile(bytes)
          await file.sync()
        } finally {
          await file.close()
        }
        // Unlike a rename, a link never replaces a file that is already there.
        try {
          await link(temporary, path)
          return true
        } catch (error) {
          if (hasCode(error, 'EEXIST')) {
            return false
          }
          throw error
        }
      } finally {
        if (created) {
          await rm(temporary, { force: true })
        }
      }
    },
    async read(key) {
      try {
        return await readFile(pathOf(key))
      } catch (error) {
        if (hasCode(error, 'ENOENT')) {
          return undefined
        }
        throw error
      }
    },
    async exists(key) {
      try {
        const file = await open(pathOf(key), 'r')
        await file.close()
        return true
      } catch (error) {
        if (hasCode(error, 'ENOENT')) {
          return false
        }
        throw error
      }
    },
    async remove(key) {
      try {
        await readFile(pathOf(key))
        await rm(pathOf(key), { force: true })
        return true
      } catch (error) {
        if (hasCode(error, 'ENOENT')) {
          return false
        }
        throw error
      }
    },
  }
}
