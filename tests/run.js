/* 執行全部測試：node tests/run.js
 *
 * 需要 Node.js 與 Playwright（npm install playwright）。
 * 會先在本機開一個小型網頁伺服器，把專案放在 /steak-timer/ 路徑下（跟 GitHub Pages 的網址結構一樣），
 * 再依序執行各個測試檔。任何一項失敗，結束代碼就不是 0。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PREFIX = '/steak-timer/';
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg',
};

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  if (!url.startsWith(PREFIX)) {
    res.writeHead(404).end('not found');
    return;
  }
  let file = path.normalize(path.join(ROOT, url.slice(PREFIX.length)));
  if (!file.startsWith(ROOT)) { // 不允許讀取專案資料夾以外的檔案
    res.writeHead(403).end('forbidden');
    return;
  }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

/** 執行一個測試檔，回傳它是否通過。必須用非同步的 spawn：同步等待會讓上面的伺服器也跟著卡住。 */
function runSuite(name, base) {
  return new Promise((resolve) => {
    console.log(`\n━━━━━━━━ ${name} ━━━━━━━━`);
    const child = spawn(process.execPath, [path.join(__dirname, `${name}.test.js`)], {
      stdio: 'inherit', env: Object.assign({}, process.env, { BASE_URL: base }),
    });
    child.on('exit', (code) => resolve(code === 0));
    child.on('error', () => resolve(false));
  });
}

server.listen(0, '127.0.0.1', async () => {
  const base = `http://localhost:${server.address().port}${PREFIX}`;
  const only = process.argv[2]; // 可指定只跑某一個，例如：node tests/run.js logic
  const suites = ['sounds', 'voice', 'pwa', 'realtime', 'logic'].filter((name) => !only || name === only);
  const failed = [];
  for (const name of suites) {
    if (!(await runSuite(name, base))) failed.push(name);
  }
  server.close();
  console.log(failed.length ? `\n✗ 有測試失敗：${failed.join('、')}` : `\n✓ 全部通過（${suites.join('、')}）`);
  process.exit(failed.length ? 1 : 0);
});
