// The offline voice test's service worker (/voice-test, tech spec §31). Keeps
// the page and its speech files on the phone so the test opens in flight mode.
// Holds nothing private: no answers, photos or sound are kept here.

const PREFIX = 'voice-test-'
const PAGE = '/voice-test'

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

async function current() {
  const names = (await caches.keys()).filter(n => n.startsWith(PREFIX)).sort()
  return names.length ? names[names.length - 1] : null
}

const pathOf = url => new URL(url, self.location.origin).pathname
const good = r => r.ok && !r.redirected

async function prepare(files, port) {
  const old = await current()
  const oldCache = old && await caches.open(old)
  const name = PREFIX + Date.now()
  try {
    const cache = await caches.open(name)
    const page = await fetch(PAGE, { cache: 'reload', credentials: 'include' })
    if (!good(page)) throw new Error('The page did not download. Check your signal and try again.')
    const html = await page.clone().text()
    await cache.put(PAGE, page)
    // Kept by path: the address can carry a version after a "?"
    const all = [...new Map((html.match(/\/_next\/static\/[^"'\\\s)]+/g) || []).map(u => [pathOf(u), u])).values(), ...files]
    let done = 0
    // Styles point at the fonts, which are added as they're found
    for (const url of all) {
      const kept = oldCache && await oldCache.match(pathOf(url))
      const res = kept || await fetch(url, { credentials: 'include' })
      if (!good(res)) throw new Error('A file did not download. Check your signal and try again.')
      if (/\.css(\?|$)/.test(url)) {
        const css = await res.clone().text()
        for (const m of css.matchAll(/url\(["']?([^"')]+)["']?\)/g)) {
          const at = new URL(m[1], new URL(url, self.location.origin))
          if (at.origin === self.location.origin && at.pathname.startsWith('/_next/')) { if (!all.some(u => pathOf(u) === at.pathname)) all.push(at.pathname) }
        }
      }
      await cache.put(pathOf(url), res)
      port.postMessage({ type: 'progress', done: ++done, total: all.length })
    }
    for (const n of await caches.keys()) if (n.startsWith(PREFIX) && n !== name) await caches.delete(n)
    port.postMessage({ type: 'done' })
  } catch (err) {
    await caches.delete(name)
    port.postMessage({ type: 'failed', message: err instanceof Error ? err.message : String(err) })
  }
}

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'prepare') event.waitUntil(prepare(event.data.files, event.ports[0]))
})

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return
  const page = event.request.mode === 'navigate' && url.pathname === PAGE
  const file = url.pathname.startsWith('/_next/static/') || url.pathname.startsWith('/voice-test/')
  if (!page && !file) return
  event.respondWith((async () => {
    const name = await current()
    const cache = name && await caches.open(name)
    // Signal: the newest page. None, or too slow: the kept one.
    if (page) {
      const kept = cache && await cache.match(PAGE)
      if (!kept) return fetch(event.request)
      return Promise.race([
        fetch(event.request).catch(() => kept),
        new Promise(r => setTimeout(() => r(kept), 2500)),
      ])
    }
    const kept = cache && await cache.match(url.pathname)
    if (kept) return kept
    const res = await fetch(event.request)
    if (cache && good(res)) await cache.put(url.pathname, res.clone())
    return res
  })())
})
