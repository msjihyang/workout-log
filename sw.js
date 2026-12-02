/* 오프라인 사용: 앱 화면 파일을 휴대폰에 저장해 두고, 인터넷이 없으면 저장본으로 연다.
   - 화면(index.html): 인터넷 먼저 시도(3초), 안 되면 저장본
   - 나머지 파일: 저장본을 바로 쓰고 뒤에서 새 버전으로 갱신
   기록 데이터는 원래 휴대폰(IndexedDB)에 있으므로 오프라인에서도 그대로 보인다. */
const CACHE = 'workout-log-v1';
const SHELL = ['./', './index.html', './style.css', './app.js', './manifest.json', './icon.svg', './icon-512.png', './apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => { })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

const timeout = (ms, p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;

  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const res = await timeout(3000, fetch(req));
        if (res.ok) cache.put('./index.html', res.clone());
        return res;
      } catch {
        return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
      }
    })());
    return;
  }

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(req);   // ?v= 까지 같은 파일만 (새 버전이면 인터넷에서 받기)
    const net = fetch(req).then(res => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => null);
    if (cached) { e.waitUntil(net); return cached; }
    return (await net) || (await cache.match(req, { ignoreSearch: true })) || Response.error();
  })());
});
