const CACHE_NAME = 'oppserve-shell-v1'
const APP_ROOT = new URL('/', self.location.origin).href

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const response = await fetch(APP_ROOT, { cache: 'reload' })
    if (!response.ok) throw new Error('Unable to cache app shell')
    const html = await response.clone().text()
    const assets = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/g)]
      .map(match => new URL(match[1], self.location.origin))
      .filter(url => url.origin === self.location.origin && url.pathname.startsWith('/assets/'))
      .map(url => url.href)
    const cache = await caches.open(CACHE_NAME)
    await cache.put(APP_ROOT, response)
    await cache.addAll(assets)
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys.filter(key => (key.startsWith('oppserve-shell-') || key.startsWith('gem-oppserve-shell-')) && key !== CACHE_NAME).map(key => caches.delete(key)))
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', event => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(async () => (await caches.match(APP_ROOT)) ?? Response.error()))
    return
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith((async () => {
      const cached = await caches.match(request)
      if (cached) return cached
      const response = await fetch(request)
      if (response.ok) (await caches.open(CACHE_NAME)).put(request, response.clone())
      return response
    })())
  }
})
