import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTextRecogniser } from '../src/integrations/ocr'

const tesseract = vi.hoisted(() => ({ createWorker: vi.fn() }))
vi.mock('tesseract.js', () => ({
  createWorker: tesseract.createWorker,
  OEM: { LSTM_ONLY: 1 },
}))

afterEach(() => {
  tesseract.createWorker.mockReset()
  vi.unstubAllGlobals()
})

describe('device text recognition', () => {
  it('rejects when worker initialization reports an error without settling', async () => {
    vi.stubGlobal('Worker', class {})
    tesseract.createWorker.mockImplementation(
      (_language, _mode, options: { errorHandler: (error: string) => void }) => {
        queueMicrotask(() => options.errorHandler('language data unavailable'))
        return new Promise(() => undefined)
      },
    )
    const recogniser = createTextRecogniser()
    await expect(recogniser.recognise(new Blob())).rejects.toThrow('language data unavailable')
    recogniser.close()
  })

  it('returns recognized text and terminates an initialized worker', async () => {
    vi.stubGlobal('Worker', class {})
    const worker = {
      recognize: vi.fn().mockResolvedValue({ data: { confidence: 90, text: 'Invoice' } }),
      terminate: vi.fn().mockResolvedValue(undefined),
    }
    tesseract.createWorker.mockResolvedValue(worker)
    const recogniser = createTextRecogniser()
    await expect(recogniser.recognise(new Blob())).resolves.toBe('Invoice')
    recogniser.close()
    await vi.waitFor(() => expect(worker.terminate).toHaveBeenCalledOnce())
  })

  it('terminates a worker that starts after reporting an initialization error', async () => {
    vi.stubGlobal('Worker', class {})
    let finish!: (worker: { terminate: () => Promise<void> }) => void
    let report!: (error: string) => void
    const terminate = vi.fn().mockResolvedValue(undefined)
    tesseract.createWorker.mockImplementation(
      (_language, _mode, options: { errorHandler: (error: string) => void }) => {
        report = options.errorHandler
        return new Promise((resolve) => { finish = resolve })
      },
    )
    const recogniser = createTextRecogniser()
    const result = recogniser.recognise(new Blob())
    await vi.waitFor(() => expect(tesseract.createWorker).toHaveBeenCalledOnce())
    report('initialization failed')
    await expect(result).rejects.toThrow('initialization failed')
    finish({ terminate })
    await vi.waitFor(() => expect(terminate).toHaveBeenCalledOnce())
    recogniser.close()
  })
})
