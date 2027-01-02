// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fileEvidenceStore } from '../server/evidence'

let directory: string

afterEach(async () => {
  if (directory) {
    await rm(directory, { recursive: true, force: true })
  }
})

describe('file evidence store', () => {
  it('removes without reading, returns false only for missing files, and retains other errors', async () => {
    directory = await mkdtemp(join(process.cwd(), '.evidence-test-'))
    const evidence = fileEvidenceStore(directory)
    const key = 'dangling'
    const path = join(directory, createHash('sha256').update(key).digest('hex'))
    await symlink(join(directory, 'missing-target'), path)

    expect(await evidence.remove(key)).toBe(true)
    expect(await evidence.remove(key)).toBe(false)

    await mkdir(path)
    await expect(evidence.remove(key)).rejects.toMatchObject({
      code: expect.stringMatching(/EISDIR/),
    })
  })
})
