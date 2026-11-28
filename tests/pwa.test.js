/* 離線與 Service Worker 測試：模擬從舊版升級、斷網後重新開啟 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

// 直接讀 sw.js 裡的版本號，之後改版不必回頭改測試
const VERSION = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8').match(/const VERSION = '([^']+)'/)[1];
const OLD_VERSION = 'steak-timer-v0';
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 393, height: 852 } });
  const p = await ctx.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message)); p.on('console', m => m.type() === 'error' && errs.push(m.text()));
  let failed = 0; const ok = (c, n, x) => { if (!c) { failed++; console.log('  ✗ FAIL:', n, x === undefined ? '' : JSON.stringify(x)); } else console.log('  ✓', n); };
  const URL = process.env.BASE_URL || 'http://localhost:8765/steak-timer/';
  // 模擬已安裝舊版（v1）的手機：先在同一個網站放一個舊快取，再載入 App
  // （先開 manifest 這個不會註冊 Service Worker 的網址，確保舊快取一定比新版 Service Worker 早存在）
  await p.goto(URL + 'manifest.webmanifest');
  await p.evaluate(async () => { const c = await caches.open('steak-timer-v0'); await c.put('./old.txt', new Response('old')); });
  await p.goto(URL);
  await p.evaluate(() => navigator.serviceWorker.ready);
  await p.reload(); await p.waitForTimeout(2200);
  ok(await p.evaluate(() => !!navigator.serviceWorker.controller), 'Service Worker 已接管頁面');
  const keys = await p.evaluate(() => caches.keys());
  ok(keys.join() === VERSION && !keys.includes(OLD_VERSION), '只留下新版快取，舊版已清除', keys);
  const cached = await p.evaluate(async (v) => (await (await caches.open(v)).keys()).map(r => new URL(r.url).pathname.replace('/steak-timer', '')).sort(), VERSION);
  ok(['/', '/index.html', '/style.css', '/js/store.js', '/js/sounds.js', '/js/audio.js', '/js/app.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png', '/js/voicemap.js'].every(f => cached.includes(f)), '所有檔案都已快取', cached);
  ok(['/voice/f1.mp3', '/voice/m1.mp3'].every(f => cached.includes(f)), '語音檔也已快取（離線時語音可用）', cached.filter(f => f.includes('voice')));
  ok((await p.textContent('#about')).startsWith('版本 ' + VERSION.replace('steak-timer-', '')), '設定頁顯示版本', await p.textContent('#about'));
  const man = await p.evaluate(async () => (await fetch('manifest.webmanifest')).json());
  ok(man.display === 'standalone' && man.start_url === './' && man.icons.length === 2, 'manifest 正確');
  // 離線
  await ctx.setOffline(true);
  await p.reload(); await p.waitForTimeout(600);
  ok(await p.title() === '牛排翻面計時器' && await p.isVisible('#startBtn'), '離線時仍可開啟');
  ok(await p.evaluate(() => getComputedStyle(document.querySelector('.btn.primary')).backgroundImage.includes('gradient')), '離線時樣式有載入');
  await p.click('#startBtn'); await p.waitForTimeout(1300);
  ok(await p.evaluate(() => window.SteakTimer.debug.state.mode === 'running') && await p.textContent('#num') === '14', '離線時可以計時（即時時鐘）', await p.textContent('#num'));
  ok(await p.evaluate(() => parseFloat(document.getElementById('ringProg').style.strokeDashoffset) < 700), '圓環有在前進');
  await p.click('#pauseBtn');
  const p2 = await ctx.newPage(); await p2.goto(URL + 'index.html?x=1'); ok(await p2.isVisible('#startBtn'), '離線時帶參數的網址也能開');
  await ctx.setOffline(false);
  console.log('  errors:', errs.filter(e => !/ERR_INTERNET_DISCONNECTED|Failed to load resource/.test(e)));
  await b.close(); process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
