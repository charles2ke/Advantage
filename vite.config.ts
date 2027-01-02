/// <reference types="vitest/config" />
import { createHash } from 'node:crypto'
import { createReadStream, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

/**
 * Content Security Policy for the built site. Only the site's own scripts and
 * styles may run, so injected markup cannot run code that reads the data kept
 * in local storage. Integrations may call any https service an administrator
 * configures (or a local one while developing), matching isSupportedBaseUrl.
 */
export const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  // Photos added to claims are shown from memory.
  "img-src 'self' blob:",
  "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')

// Only added to the build: the development server injects inline scripts for hot reloading.
function contentSecurityPolicyPlugin(): Plugin {
  return {
    name: 'advantage-content-security-policy',
    apply: 'build',
    transformIndexHtml: () => [
      {
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', content: contentSecurityPolicy },
        injectTo: 'head-prepend',
      },
    ],
  }
}

const resolvePackage = createRequire(import.meta.url).resolve

/**
 * What reading the writing in photos needs. Served from the site itself, so
 * that no other host is involved, and only downloaded when a photo is read.
 */
const ocrAssets: Record<string, string> = {
  'worker.min.js': 'tesseract.js/dist/worker.min.js',
  'tesseract-core-lstm.wasm.js': 'tesseract.js-core/tesseract-core-lstm.wasm.js',
  'tesseract-core-simd-lstm.wasm.js': 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js',
  'tesseract-core-relaxedsimd-lstm.wasm.js':
    'tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm.js',
  'eng.traineddata.gz': '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
}

function ocrAssetsPlugin(): Plugin {
  let server = false
  return {
    name: 'advantage-ocr-assets',
    configResolved(config) {
      server = Boolean(config.build.ssr)
    },
    configureServer({ config, middlewares }) {
      middlewares.use((request, response, next) => {
        const path = (request.url ?? '').split('?')[0]
        const asset = ocrAssets[path.replace(`${config.base}ocr/`, '')]
        if (!asset) {
          next()
          return
        }
        if (path.endsWith('.js')) {
          response.setHeader('Content-Type', 'text/javascript')
        }
        createReadStream(resolvePackage(asset)).pipe(response)
      })
    },
    generateBundle() {
      if (server) {
        return
      }
      for (const [name, asset] of Object.entries(ocrAssets)) {
        this.emitFile({
          type: 'asset',
          fileName: `ocr/${name}`,
          source: readFileSync(resolvePackage(asset)),
        })
      }
    },
  }
}

/**
 * Writes the service worker with the list of files that make up this build. The version comes from
 * their contents, so a new build replaces the kept files. The large files that read the writing in
 * photos are left out.
 */
function offlinePlugin(): Plugin {
  let server = false
  return {
    name: 'advantage-offline',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      server = Boolean(config.build.ssr)
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        if (server) {
          return
        }
        const hash = createHash('sha256')
        const files = ['./']
        for (const [name, output] of Object.entries(bundle)) {
          if (name.startsWith('ocr/')) {
            continue
          }
          hash.update(name).update(output.type === 'chunk' ? output.code : output.source)
          if (name !== 'index.html') {
            files.push(name)
          }
        }
        for (const name of readdirSync('public')) {
          hash.update(name).update(readFileSync(`public/${name}`))
          files.push(name)
        }
        this.emitFile({
          type: 'asset',
          fileName: 'offline.js',
          source: readFileSync('src/offline.js', 'utf8')
            .replace('__VERSION__', hash.digest('hex').slice(0, 16))
            .replace('__FILES__', JSON.stringify(files)),
        })
      },
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  // Set BASE_PATH (e.g. /Advantage/) when deploying to a GitHub Pages project site.
  base: process.env.BASE_PATH ?? '/',
  plugins: [react(), contentSecurityPolicyPlugin(), ocrAssetsPlugin(), offlinePlugin()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
    css: false,
  },
})
