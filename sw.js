/* Garde l'appli disponible sans réseau (les données, elles, sont gérées par Firebase + la file locale) */
const CACHE = 'pcc-v23';
const SHELL = ['./', 'index.html', 'styles.css', 'app.js', 'backend.js', 'firebase-config.js', 'manifest.webmanifest', 'icon-192.png', 'zxing-browser.min.js', 'qrcode.js', 'leaflet.js', 'leaflet.css', 'tracks.js', 'coureur.html', 'coureur.js', 'coureur.webmanifest', 'coureur-192.png', 'logo-tbv.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const r = e.request; if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.origin === location.origin) {        // réseau d'abord (mises à jour), cache si hors ligne
    e.respondWith(fetch(r).then(res => { const cp = res.clone(); caches.open(CACHE).then(c => c.put(r, cp)); return res; })
      .catch(() => caches.match(r, {ignoreSearch: true}).then(m => m || caches.match(u.pathname.includes('coureur') ? 'coureur.html' : 'index.html'))));
  } else if (u.hostname === 'www.gstatic.com' && u.pathname.startsWith('/firebasejs/')) {   // SDK Firebase : cache d'abord
    e.respondWith(caches.match(r).then(m => m || fetch(r).then(res => { const cp = res.clone(); caches.open(CACHE).then(c => c.put(r, cp)); return res; })));
  }
});
