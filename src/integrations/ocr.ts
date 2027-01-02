import type { Worker as OcrWorker } from 'tesseract.js'
import type { TextRecogniser } from '../domain/claimEvidence'

/** Below this confidence the "text" is usually texture in a photo rather than writing. */
const MIN_CONFIDENCE = 60

/** The recogniser, its language data and its worker are served with the site (see vite.config.ts). */
function assetsUrl(): string {
  return new URL(`${import.meta.env.BASE_URL}ocr`, window.location.href).href
}

async function startWorker(): Promise<OcrWorker> {
  const { createWorker, OEM } = await import('tesseract.js')
  const assets = assetsUrl()
  let initializing = true
  let failed = false
  let rejectInitialization!: (reason: unknown) => void
  const initializationFailure = new Promise<never>((_, reject) => {
    rejectInitialization = reject
  })
  const starting = createWorker('eng', OEM.LSTM_ONLY, {
    workerPath: `${assets}/worker.min.js`,
    corePath: assets,
    langPath: assets,
    // A worker loaded from its own address keeps the page free of blob scripts.
    workerBlobURL: false,
    cacheMethod: 'none',
    errorHandler: (error: unknown) => {
      if (initializing) {
        failed = true
        rejectInitialization(error instanceof Error ? error : new Error(String(error)))
      }
    },
  })
  void starting.then((running) => {
    if (failed) void running.terminate().catch(() => undefined)
  }, () => undefined)
  try {
    return await Promise.race([starting, initializationFailure])
  } finally {
    initializing = false
  }
}

/**
 * Reads the text in photos and scanned pages on this device: nothing is
 * uploaded. The recogniser is several megabytes, so it is only downloaded when
 * the first image is read, and released with close.
 */
export function createTextRecogniser(): { recognise: TextRecogniser; close: () => void } {
  let worker: Promise<OcrWorker> | undefined
  return {
    async recognise(image) {
      if (typeof Worker === 'undefined') {
        return ''
      }
      worker ??= startWorker()
      const { data } = await (await worker).recognize(image)
      return data.confidence >= MIN_CONFIDENCE ? data.text : ''
    },
    close() {
      worker?.then((running) => running.terminate()).catch(() => undefined)
      worker = undefined
    },
  }
}
