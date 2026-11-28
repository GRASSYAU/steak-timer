/* Service Worker：讓計時器可以離線使用、加到主畫面
 *
 * 策略是「網路優先」：有網路就向伺服器拿最新的檔案（並順手更新快取），沒網路才用快取。
 * 所以平常更新程式後，手機重新打開 App 就會拿到新版。
 *
 * ★ 每次修改程式後，請把下面的 VERSION 加 1（例如 v2 → v3）。
 *   版本變了，瀏覽器才會重新下載整份離線快取，並清掉舊版。設定頁最下方會顯示目前版本。
 * ★ 新增檔案時，記得把路徑加進 FILES，離線時才讀得到。
 */
const VERSION = 'steak-timer-v4';

const FILES = [
  './',
  './index.html',
  './style.css',
  './js/store.js',
  './js/sounds.js',
  './js/voicemap.js',
  './js/audio.js',
  './js/app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

// 語音檔比較大（每個約 1 MB）。下載失敗時不該連帶讓整個離線功能裝不起來，所以和上面的必要檔案分開處理。
const VOICE_FILES = ['./voice/f1.mp3', './voice/m1.mp3'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION)
      // cache: 'reload' 表示略過瀏覽器的 HTTP 快取，直接向伺服器要最新的檔案
      .then((cache) => cache.addAll(FILES.map((url) => new Request(url, { cache: 'reload' })))
        .then(() => Promise.all(VOICE_FILES.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => {})))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== VERSION).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

/** 向伺服器要檔案。cache: 'no-cache' 會確認檔案有沒有更新，避免 HTML 與 JS 新舊版本混在一起。 */
function fromNetwork(request) {
  return fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' }).then((response) => {
    if (!response.ok) return response;
    // 經過轉址的回應不能直接拿來回覆頁面請求，重新包裝成一般回應
    const clean = response.redirected
      ? new Response(response.body, { status: response.status, statusText: response.statusText, headers: response.headers })
      : response;
    const copy = clean.clone();
    caches.open(VERSION).then((cache) => cache.put(request, copy)).catch(() => {});
    return clean;
  });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(
    fromNetwork(request).catch(() =>
      caches.match(request, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html'))
    )
  );
});
