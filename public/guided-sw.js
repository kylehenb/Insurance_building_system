// The guided inspection's service worker (/guided, tech spec §32). Keeps the
// app on the phone so a job link opens with no signal. The kept copy always
// opens first; a newer one is fetched in the background for next time, so the
// app never changes in the middle of an inspection. The page is the same for
// every job: answers and photos are kept by the app itself, not here.

const PREFIX = 'guided-'
const PAGE = '/guided'
// The voice and speech files: big, and only change with their folder's name
const VOICE = 'inspection-voice'

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

const versions = async () => (await caches.keys()).filter(n => n.startsWith(PREFIX)).sort()
const pathOf = url => new URL(url, self.location.origin).pathname
const good = r => r.ok && !r.redirected

async function keptPage() {
  // Newest first. One without a page never finished downloading.
  for (const name of (await versions()).reverse()) {
    const page = await (await caches.open(name)).match(PAGE)
    if (page) return page
  }
}

async function prepare() {
  const page = await fetch(PAGE, { cache: 'reload' })
  if (!good(page)) throw new Error('The page did not download')
  const html = await page.clone().text()
  const old = await keptPage()
  if (old && (await old.text()) === html) return 'same'
  const name = PREFIX + Date.now()
  try {
    const cache = await caches.open(name)
    const files = new Set((html.match(/\/_next\/static\/[^"'\\\s)]+/g) || []))
    // Styles point at the fonts, which are added to the list as they're found
    for (const url of files) {
      const res = (await caches.match(pathOf(url))) || (await fetch(url))
      if (!good(res)) throw new Error('A file did not download')
      if (/\.css(\?|$)/.test(url)) {
        for (const m of (await res.clone().text()).matchAll(/url\(["']?([^"')]+)["']?\)/g)) {
          const at = new URL(m[1], new URL(url, self.location.origin))
          if (at.origin === self.location.origin && at.pathname.startsWith('/_next/')) files.add(at.pathname)
        }
      }
      // Parts loaded later, such as the one that listens, are named inside others
      if (/\.js(\?|$)/.test(url)) for (const m of (await res.clone().text()).matchAll(/static\/(?:chunks|media)\/[\w.~-]+\.(?:js|css)/g)) files.add(`/_next/${m[0]}`)
      await cache.put(pathOf(url), res)
    }
    // Last, so a half-finished copy is never opened
    await cache.put(PAGE, page)
  } catch (err) {
    await caches.delete(name)
    throw err
  }
  // The one before stays, for a page still open on it
  for (const n of (await versions()).slice(0, -2)) await caches.delete(n)
  return old ? 'new' : 'first'
}

async function voice(files, port) {
  try {
    const cache = await caches.open(VOICE)
    let done = 0
    for (const path of files) {
      if (!(await cache.match(path))) {
        // The voice test may have it already
        const res = (await caches.match(path)) || (await fetch(path))
        if (!good(res)) throw new Error('A file did not download')
        await cache.put(path, res)
      }
      port.postMessage({ type: 'progress', done: ++done, total: files.length })
    }
    for (const kept of await cache.keys()) if (!files.includes(pathOf(kept.url))) await cache.delete(kept)
    port.postMessage({ type: 'done' })
  } catch {
    port.postMessage({ type: 'failed' })
  }
}

let preparing = null
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'voice') return event.waitUntil(voice(event.data.files, event.ports[0]))
  if (!event.data || event.data.type !== 'prepare') return
  preparing ??= prepare().finally(() => { preparing = null })
  event.waitUntil(preparing.then(result => event.ports[0].postMessage({ result }), () => event.ports[0].postMessage({ result: 'failed' })))
})

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return
  if (event.request.mode === 'navigate' && url.pathname === PAGE) {
    event.respondWith(keptPage().then(kept => kept || fetch(event.request)))
  } else if (url.pathname.startsWith('/_next/static/') || url.pathname.startsWith('/voice-test/') || url.pathname.startsWith('/guided/')) {
    event.respondWith(caches.match(url.pathname).then(kept => kept || fetch(event.request)))
  }
})
