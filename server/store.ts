import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { coerceState, emptyState, type AppState } from '../src/state/storage'

/** Where the server keeps the platform state between restarts. */
export interface StateStore {
  load(): Promise<AppState>
  save(state: AppState): Promise<void>
}

/** Keeps the state in memory only, for tests and throwaway instances. */
export function memoryStore(initial: AppState = emptyState): StateStore & { saved: AppState } {
  const store = {
    saved: initial,
    async load() {
      return store.saved
    },
    async save(state: AppState) {
      store.saved = state
    },
  }
  return store
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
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
      if (typeof parsed !== 'object' || parsed === null) {
        // Starting empty would overwrite the only copy of the data on the next save.
        throw new Error(`${path} cannot be read. Move it aside or restore it before starting the server.`)
      }
      return coerceState(parsed)
    },
    async save(state: AppState) {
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
