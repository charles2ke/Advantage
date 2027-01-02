/*
 * Service worker that keeps the site itself on the device, so policies and claims, which are
 * already stored in the browser, can be read without a signal. The build fills in the two
 * constants below. Only the site's own files are kept: records and API answers never are.
 */
const VERSION = '__VERSION__'
const FILES = __FILES__

const here = self.registration.scope
// CacheStorage is shared by every service worker on this origin. Keep each deployed app path in
// its own namespace so activating one installation cannot evict another installation's files.
const scopePath = encodeURIComponent(new URL(here).pathname)
const PREFIX = `advantage-site-${scopePath.length}:${scopePath}:`
const CACHE = PREFIX + VERSION
/** How long a page waits for a weak connection before the kept copy is shown. */
const PATIENCE_MS = 3000

const kept = new Set(FILES.map((file) => new URL(file, here).href))
const indexPage = new URL('index.html', here).href

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll([...kept].map((url) => new Request(url, { cache: 'reload' })))),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith(PREFIX) && name !== CACHE)
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

async function keptCopy(url) {
  const cache = await caches.open(CACHE)
  return cache.match(url)
}

async function openPage(request) {
  const network = fetch(request)
  const copy = await keptCopy(here)
  if (!copy) {
    return network
  }
  const patience = new Promise((resolve) => setTimeout(() => resolve(copy), PATIENCE_MS))
  return Promise.race([network.catch(() => copy), patience])
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') {
    return
  }
  const url = request.url.split(/[?#]/)[0]
  if (request.mode === 'navigate' && (url === here || url === indexPage)) {
    event.respondWith(openPage(request))
  } else if (kept.has(url)) {
    event.respondWith(keptCopy(url).then((copy) => copy ?? fetch(request)))
  }
})
