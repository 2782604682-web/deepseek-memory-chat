/**
 * 仅缓存「应用外壳」与静态资源，让手机端断网时还能打开界面。
 * 对话内容本身在 IndexedDB，接口请求一律走网络，不进缓存。
 */
const VERSION = 'v1'
const SHELL_CACHE = `shell-${VERSION}`
const ASSET_CACHE = `assets-${VERSION}`
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png']

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== SHELL_CACHE && key !== ASSET_CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  )
})

const isStaticAsset = (url) =>
  url.pathname.includes('/static/') ||
  /\.(?:png|svg|woff2?|ttf|css|js)$/.test(url.pathname)

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') {
    return
  }
  const url = new URL(request.url)
  // 只接管同源请求；模型接口在别的域，必须直连
  if (url.origin !== self.location.origin) {
    return
  }
  if (request.mode === 'navigate') {
    // 页面：网络优先，失败退回缓存的外壳（离线可打开）
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone()
          caches.open(SHELL_CACHE).then((cache) => cache.put('./index.html', copy)).catch(() => undefined)
          return response
        })
        .catch(() => caches.match('./index.html').then((cached) => cached ?? Response.error()))
    )
    return
  }
  if (!isStaticAsset(url)) {
    return
  }
  // 静态资源：先给缓存，同时后台更新
  event.respondWith(
    caches.open(ASSET_CACHE).then(async (cache) => {
      const cached = await cache.match(request)
      const network = fetch(request)
        .then((response) => {
          if (response.ok) {
            cache.put(request, response.clone()).catch(() => undefined)
          }
          return response
        })
        .catch(() => undefined)
      return cached ?? (await network) ?? Response.error()
    })
  )
})
