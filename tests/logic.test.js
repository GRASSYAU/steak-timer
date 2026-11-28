/* 計時邏輯與介面的自動化測試
 *
 * 使用「模擬時鐘」：時間完全由測試推進，所以 5 分鐘的計時幾秒內就能驗證，而且每次結果都一樣。
 * 語音與音訊函式會被包一層記錄器（spy），用來檢查「什麼時候排了什麼聲音」。
 */
const { chromium } = require('playwright');
const URL = process.env.BASE_URL || 'http://localhost:8765/steak-timer/';
let failed = 0, passed = 0;
const ok = (cond, name, extra) => { if (cond) { passed++; } else { failed++; console.log('  ✗ FAIL:', name, extra === undefined ? '' : JSON.stringify(extra)); } };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

const FAKE_SPEECH = () => {
  window.__spoken = [];
  window.SpeechSynthesisUtterance = function (t) { this.text = t; };
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: {
    speaking: false, pending: false,
    getVoices() { return [{ name: '美佳', lang: 'zh-TW', voiceURI: 'meijia', default: true }, { name: 'Eddy', lang: 'zh-TW', voiceURI: 'eddy' }, { name: 'Sin-ji', lang: 'zh-HK', voiceURI: 'sinji' }]; },
    speak(u) {
      window.__spoken.push({ text: u.text, vol: u.volume, lang: u.lang, voice: u.voice && u.voice.name, at: Date.now() - window.__t0 });
      if (!window.__noEnd) setTimeout(() => { if (u.onend) u.onend({}); }, 400); // 模擬這句話講了 0.4 秒
    },
    cancel() {}, addEventListener() {},
  } });
};
const SPY = () => {
  const A = window.SteakTimer.audio; window.__ev = []; window.__t0 = Date.now();
  ['cue', 'tick', 'finish', 'blip', 'startSignal', 'endSignal', 'stop', 'preview'].forEach((k) => {
    const orig = A[k];
    A[k] = function (...a) { window.__ev.push({ k, d: typeof a[0] === 'number' ? a[0] : 0, a: a.slice(0, 2), at: Date.now() - window.__t0 }); return orig.apply(A, a); };
  });
};

async function open(browser, init, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 393, height: 852 }, hasTouch: false, userAgent: opts.userAgent, permissions: opts.permissions });
  const page = await ctx.newPage(); page.setDefaultTimeout(8000);
  page.errs = [];
  page.on('pageerror', (e) => page.errs.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') page.errs.push('console: ' + m.text()); });
  await page.clock.install({ time: new Date('2026-11-28T18:00:00') });
  await page.addInitScript(FAKE_SPEECH);
  if (init) await page.addInitScript(init);
  await page.goto(URL + (opts.query || ''));
  await page.clock.pauseAt(new Date('2026-11-28T18:00:10')); // 之後時間只會因 run / jump 前進
  // 測試工具每觸發一次計時器約需 4ms，所以把畫面重畫降到每 200ms 一次（只影響測試速度，不影響計時邏輯）
  await page.evaluate(() => { window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 200); });
  await page.evaluate(SPY);
  page.t = 0;
  return page;
}
const st = (p) => p.evaluate(() => { const T = window.SteakTimer.debug.state; return { mode: T.mode, round: T.round, total: T.total === Infinity ? 'inf' : T.total }; });
const ev = (p, k) => p.evaluate((k) => window.__ev.filter((e) => !k || e.k === k), k);
const spoken = (p) => p.evaluate(() => window.__spoken);
const text = (p, id) => p.textContent('#' + id);
const recs = (p) => p.evaluate(() => window.SteakTimer.store.records.all());
const run = async (p, ms) => { await p.clock.runFor(ms); p.t += ms; };
const runTo = async (p, abs) => { if (abs > p.t) await run(p, abs - p.t); };
const jump = async (p, ms) => { await p.clock.fastForward(ms); p.t += ms; };

(async () => {
  const browser = await chromium.launch();
  let p;

  console.log('T1 預設值');
  p = await open(browser);
  ok(await text(p, 'intVal') === '15', '間隔 15'); ok(await text(p, 'rndVal') === '20', '輪數 20');
  ok((await text(p, 'totalHint')) === '總時間 5:00', '總時間', await text(p, 'totalHint'));
  ok(await p.locator('#segments path').count() === 20, '外圈 20 格');
  ok(await text(p, 'num') === '15', '數字 15'); ok(await text(p, 'sub') === '準備開始', '副標');
  ok(await p.isVisible('#startBtn') && !(await p.isVisible('#pauseBtn')), '只顯示開始');

  console.log('T2 完整 15 秒 × 20 輪');
  await p.click('#startBtn');
  ok((await st(p)).mode === 'running', 'running');
  ok((await ev(p, 'startSignal')).length === 1, 'startSignal');
  ok((await spoken(p))[0]?.text === '開始' && (await spoken(p))[0].lang === 'zh-TW', '語音「開始」', await spoken(p));
  ok(await p.isVisible('#pauseBtn') && await p.isVisible('#minusRound') && await p.isVisible('#endBtn'), '計時中按鈕');
  ok((await ev(p, 'blip')).length === 0, '語音「開始」還在講時不響短音');
  await runTo(p, 7010);
  ok((await ev(p, 'blip')).length === 1 && near((await ev(p, 'blip'))[0].at, 600, 5), '「開始」講完才響短音', await ev(p, 'blip'));
  ok(await text(p, 'num') === '8', '7 秒後顯示 8', await text(p, 'num'));
  ok(await text(p, 'statElapsed') === '0:07' && await text(p, 'statLeft') === '4:53', '已過/剩餘', [await text(p, 'statElapsed'), await text(p, 'statLeft')]);
  await runTo(p, 14990);
  ok(await text(p, 'num') === '1' && (await st(p)).round === 1, '14.99 秒仍是第 1 輪、顯示 1');
  await runTo(p, 15060);
  let s = await st(p); ok(s.round === 2, '15 秒後第 2 輪', s);
  ok(await text(p, 'sub') === '第 2 / 20 輪', '副標第 2/20', await text(p, 'sub'));
  let ticks = await ev(p, 'tick'), cues = await ev(p, 'cue');
  ok(ticks.length === 3 && ticks.every((t, i) => near(t.at + t.d * 1000, 12000 + i * 1000, 3)), '預告音準時在 12/13/14 秒', ticks);
  ok(cues.length === 1 && near(cues[0].at + cues[0].d * 1000, 15000, 3), '提示聲準時在 15 秒', cues);
  await runTo(p, 16000);
  let sp = await spoken(p);
  ok(sp[1]?.text === '翻面，第 1 次' && near(sp[1].at, 15000 + 620, 60), '語音在提示聲後播報', sp);
  ok(await p.locator('#segments path.done').count() === 1 && await p.locator('#segments path.current').count() === 1, '外圈進度');
  await runTo(p, 299900);
  s = await st(p); ok(s.mode === 'running' && s.round === 20, '結束前仍在第 20 輪', s);
  ok(await text(p, 'statElapsed') === '4:59' && await text(p, 'statLeft') === '0:01' && await text(p, 'statDone') === '19 輪', '最後一秒的資訊列', [await text(p, 'statElapsed'), await text(p, 'statLeft'), await text(p, 'statDone')]);
  await runTo(p, 300060);
  s = await st(p); ok(s.mode === 'done', '完成', s);
  const fin = await ev(p, 'finish');
  ok(fin.length === 1 && near(fin[0].at + fin[0].d * 1000, 300000, 3), '結束音樂準時在 300 秒', fin);
  ok((await ev(p, 'cue')).length === 19, '提示聲 19 次', (await ev(p, 'cue')).length);
  ok((await ev(p, 'tick')).length === 60, '預告音 60 次', (await ev(p, 'tick')).length);
  await runTo(p, 306000);
  sp = (await spoken(p)).map((x) => x.text);
  ok(sp.length === 21 && sp[18] === '翻面，還剩兩輪' && sp[19] === '翻面，最後一輪' && sp[20] === '計時完成' && sp[17] === '翻面，第 17 次', '語音內容', sp.slice(15));
  ok(near((await spoken(p))[20].at, 300000 + 5000 + 150, 80), '「計時完成」在音樂之後');
  ok(await text(p, 'sub') === '共 20 輪 · 5:00', '完成副標', await text(p, 'sub'));
  ok(await text(p, 'note') === '已記錄，評分可以之後再補', '完成說明');
  let r = await recs(p);
  ok(r.length === 1 && r[0].roundsDone === 20 && r[0].activeSec === 300 && r[0].endedBy === 'auto' && r[0].roundsPlanned === 20 && r[0].intervalSec === 15 && r[0].pausedSec === 0, '自動記錄', r);
  ok(await p.isVisible('#againBtn') && await p.isVisible('#logBtn') && await p.isVisible('#backBtn'), '完成按鈕');
  ok(await p.locator('#segments path.done').count() === 20, '外圈全滿');
  await p.click('#backBtn'); ok((await st(p)).mode === 'idle' && await text(p, 'num') === '15', '返回待機');
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  console.log('T3 在預排視窗內暫停');
  p = await open(browser);
  await p.click('#startBtn'); await runTo(p, 14900);
  ok((await ev(p, 'cue')).length === 1, '已預排提示聲');
  const stopsBefore = (await ev(p, 'stop')).length;
  await p.click('#pauseBtn');
  ok((await st(p)).mode === 'paused' && (await ev(p, 'stop')).length === stopsBefore + 1, '暫停並取消聲音');
  ok((await text(p, 'sub')).startsWith('已暫停'), '副標已暫停');
  await run(p, 30000);
  ok((await st(p)).round === 1 && (await ev(p, 'cue')).length === 1, '暫停期間不前進');
  await p.click('#resumeBtn'); await run(p, 60);
  ok((await ev(p, 'cue')).length === 2, '恢復後重新預排', await ev(p, 'cue'));
  await run(p, 100); ok((await st(p)).round === 2, '恢復後進入第 2 輪');
  await p.click('#pauseBtn'); await p.click('#endPausedBtn');
  r = await recs(p); ok(r.length === 1 && r[0].endedBy === 'manual' && r[0].roundsDone === 1 && r[0].pausedSec === 30 && r[0].activeSec === 15, '暫停中結束並記錄', r);
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  console.log('T4 計時中增減輪數');
  p = await open(browser, () => localStorage.setItem('steak-timer:v2:settings', JSON.stringify({ rounds: 3, mode: 'cue' })));
  ok(await text(p, 'rndVal') === '3', '讀到已存設定');
  await p.click('#startBtn');
  ok((await ev(p, 'blip')).length === 1 && (await ev(p, 'blip'))[0].at === 0, '純提示聲模式：按開始立刻響短音', await ev(p, 'blip'));
  await runTo(p, 31000);
  ok((await st(p)).round === 3, '第 3 輪');
  ok(await p.isDisabled('#minusRound'), '最後一輪不能再減');
  await p.click('#plusRound'); ok((await st(p)).total === 4 && await p.locator('#segments path').count() === 4, '+1 → 4 輪');
  await p.click('#minusRound'); ok((await st(p)).total === 3, '-1 → 3 輪');
  await runTo(p, 44900); // 44.9 秒：最後一輪的結束音樂已預排
  ok((await ev(p, 'finish')).length === 1, '已預排結束音樂');
  await p.click('#plusRound'); await run(p, 200);
  s = await st(p); ok(s.mode === 'running' && s.round === 4 && s.total === 4, '加一輪後繼續', s);
  ok((await ev(p, 'cue')).filter((e) => e.at > 44000).length === 1, '改排提示聲', await ev(p, 'cue'));
  await run(p, 15000);
  ok((await st(p)).mode === 'done' && (await ev(p, 'finish')).length === 2, '第 4 輪結束');
  ok((await spoken(p)).length === 0, '提示聲模式不播語音', await spoken(p));
  r = await recs(p); ok(r[0].roundsDone === 4 && r[0].roundsPlanned === 4 && r[0].activeSec === 60, '記錄 4 輪', r);
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  console.log('T5 手動結束（確認對話框）');
  p = await open(browser);
  await p.click('#startBtn'); await runTo(p, 40000);
  await p.click('#endBtn'); await run(p, 400);
  ok(await p.isVisible('#confirmSheet') && await text(p, 'cfOk') === '結束並記錄', '顯示確認');
  await run(p, 6000); ok((await st(p)).round === 4, '確認期間計時不停', await st(p));
  await p.click('#cfCancel'); await run(p, 500);
  ok((await st(p)).mode === 'running' && !(await p.isVisible('#confirmSheet')), '取消後繼續');
  await p.click('#endBtn'); await run(p, 400); await p.click('#cfOk'); await run(p, 500);
  s = await st(p); ok(s.mode === 'done', '已結束', s);
  ok((await ev(p, 'endSignal')).length === 1 && (await ev(p, 'finish')).length === 0, '只播結束短音');
  r = await recs(p); ok(r[0].endedBy === 'manual' && r[0].roundsDone === 3 && near(r[0].activeSec, 47, 1), '手動紀錄', r);
  ok((await text(p, 'sub')).startsWith('共 3 輪'), '副標', await text(p, 'sub'));
  // 自然結束時確認框自動關閉
  await p.click('#againBtn'); await run(p, 299000); await p.click('#endBtn'); await run(p, 300);
  ok(await p.isVisible('#confirmSheet'), '確認框開啟'); await run(p, 1500);
  ok((await st(p)).mode === 'done' && !(await p.isVisible('#confirmSheet')), '自然結束時關閉確認框');
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  console.log('T6 無限循環 / 放棄 / 未滿一輪');
  p = await open(browser);
  await p.click('#infBtn');
  ok(await text(p, 'rndVal') === '∞' && await p.locator('#segments path').count() === 0, '無限模式');
  ok((await text(p, 'totalHint')).includes('直到按下結束'), '提示文字', await text(p, 'totalHint'));
  await p.click('#startBtn'); await runTo(p, 61000);
  s = await st(p); ok(s.round === 5 && s.total === 'inf', '第 5 輪', s);
  ok(!(await p.isVisible('#minusRound')) && !(await p.isVisible('#plusRound')), '隱藏增減輪數');
  ok(await text(p, 'statLeft') === '∞' && await text(p, 'sub') === '第 5 輪', '顯示', [await text(p, 'statLeft'), await text(p, 'sub')]);
  ok((await spoken(p)).slice(-1)[0].text === '翻面，第 4 次', '語音', (await spoken(p)).slice(-1));
  await p.click('#pauseBtn'); await p.click('#discardBtn'); await run(p, 400); await p.click('#cfOk'); await run(p, 500);
  ok((await st(p)).mode === 'idle' && (await recs(p)).length === 0, '放棄不留紀錄');
  await p.click('#startBtn'); await run(p, 5000); await p.click('#pauseBtn'); await p.click('#endPausedBtn');
  ok((await recs(p)).length === 0 && await text(p, 'note') === '未滿一輪，沒有自動記錄', '未滿一輪不記錄', await text(p, 'note'));
  await p.click('#logBtn'); await run(p, 500);
  ok((await recs(p)).length === 1 && await p.isVisible('#editorSheet'), '手動補記');
  // 一小時上限
  await p.keyboard.press('Escape'); await run(p, 500); await p.click('#backBtn'); await p.click('#startBtn');
  await run(p, 20000); await jump(p, 3600000 - 20000); await run(p, 200);
  s = await st(p); ok(s.mode === 'done', '無限循環一小時自動結束', s);
  r = await recs(p); ok(r[0].roundsDone === 240 && r[0].roundsPlanned === null, '記錄 240 輪', r[0]);
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  console.log('T7 背景回來後對上真實時間');
  p = await open(browser);
  await p.click('#startBtn'); await runTo(p, 20000);
  let cueN = (await ev(p, 'cue')).length, spN = (await spoken(p)).length;
  await jump(p, 47000); await run(p, 100);
  s = await st(p); ok(s.round === 5, '跳過 47 秒後在第 5 輪', s);
  ok((await ev(p, 'cue')).length === cueN && (await spoken(p)).length === spN, '不補響過期提示');
  ok((await text(p, 'toast')).includes('略過 3 次'), '提示訊息', await text(p, 'toast'));
  ok(await text(p, 'num') === '8', '倒數對上真實時間', await text(p, 'num'));
  await jump(p, 600000); await run(p, 100);
  ok((await st(p)).mode === 'done' && (await ev(p, 'finish')).length === 1, '離開期間已結束 → 回來立刻播結束音樂', await ev(p, 'finish'));
  r = await recs(p); ok(r[0].roundsDone === 20 && r[0].activeSec === 300, '紀錄正確', r);
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();
  // 邊界情況：提示聲剛排好（還沒響）就被切到背景，整場結束後才回來 → 仍然要播結束音樂
  p = await open(browser);
  await p.click('#startBtn'); await runTo(p, 14900);
  ok((await ev(p, 'cue')).length === 1 && (await ev(p, 'finish')).length === 0, '提示聲已預排');
  await jump(p, 600000); await run(p, 100);
  ok((await st(p)).mode === 'done' && (await ev(p, 'finish')).length === 1, '預排後離開、結束後才回來：仍播結束音樂', await ev(p, 'finish'));
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  console.log('T8 設定頁');
  p = await open(browser);
  await p.click('#settingsBtn'); await run(p, 500);
  ok(await p.isVisible('#settingsSheet'), '開啟設定');
  ok(await p.locator('#cueList .opt').count() === 5 && await p.locator('#finishList .opt').count() === 4, '音效清單');
  ok(await p.getAttribute('#modeSeg [data-mode=both]', 'aria-checked') === 'true', '預設兩者');
  ok(await p.isVisible('#voiceRow'), '兩個臺灣語音 → 顯示人聲選單');
  ok((await p.locator('#voiceSel option').allTextContents()).join() === '系統預設,美佳,Eddy', '排除粵語', await p.locator('#voiceSel option').allTextContents());
  await p.click('#cueList [data-id=wood]');
  ok((await ev(p, 'preview')).slice(-1)[0].a.join() === 'cue,wood', '試聽木魚', await ev(p, 'preview'));
  await p.click('#finishList [data-id=alarm]');
  ok((await ev(p, 'preview')).slice(-1)[0].a.join() === 'finish,alarm', '試聽鬧鈴');
  await p.click('#modeSeg [data-mode=voice]');
  ok((await spoken(p)).slice(-1)[0].text === '翻面，第 1 次', '切到語音立刻試聽');
  await p.selectOption('#voiceSel', 'eddy');
  ok((await spoken(p)).slice(-1)[0].voice === 'Eddy', '指定人聲', (await spoken(p)).slice(-1));
  await p.fill('#voiceVol', '40'); await p.dispatchEvent('#voiceVol', 'change');
  ok(near((await spoken(p)).slice(-1)[0].vol, 0.4, 0.001), '語音音量 40%');
  await p.fill('#cueVol', '50'); await p.dispatchEvent('#cueVol', 'change');
  ok(await text(p, 'cueVolVal') === '50%', '提示聲音量顯示');
  await p.click('#swPrewarn');
  let saved = await p.evaluate(() => JSON.parse(localStorage.getItem('steak-timer:v2:settings')));
  ok(saved.cue === 'wood' && saved.finish === 'alarm' && saved.mode === 'voice' && saved.voiceURI === 'eddy' && saved.voiceVolume === 40 && saved.cueVolume === 50 && saved.prewarn === false, '設定已儲存', saved);
  await p.click('#settingsSheet [data-close].btn'); await run(p, 500);
  ok(!(await p.isVisible('#settingsSheet')), '關閉設定');
  await p.evaluate(() => { window.__ev.length = 0; window.__spoken.length = 0; });
  await p.click('#startBtn'); await run(p, 31000);
  ok((await ev(p, 'cue')).length === 0 && (await ev(p, 'tick')).length === 0, '語音模式＋關閉預告音：沒有提示聲', await ev(p));
  sp = await spoken(p); ok(sp.length === 3 && near(sp[1].at - sp[0].at, 15000, 60), '語音準時、無延遲', sp);
  await p.reload(); await p.evaluate(() => { window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 200); }); await p.evaluate(SPY);
  ok((await st(p)).mode === 'idle', '重新載入後回到待機');
  await p.click('#settingsBtn'); await run(p, 400);
  ok(await p.getAttribute('#cueList [data-id=wood]', 'aria-checked') === 'true' && await p.getAttribute('#swPrewarn', 'aria-checked') === 'false' && await p.inputValue('#voiceVol') === '40', '重新載入後設定仍在');
  await p.fill('#voiceVol', '0'); await p.dispatchEvent('#voiceVol', 'change');
  await p.keyboard.press('Escape'); await run(p, 500);
  await p.evaluate(() => { window.__spoken.length = 0; });
  await p.click('#startBtn'); await run(p, 16000);
  ok((await spoken(p)).length === 0, '語音音量 0 不播報', await spoken(p));
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  console.log('T9 快速設定（長按連續調整、範圍限制、空白鍵）');
  p = await open(browser);
  await p.click('#intPlus'); ok(await text(p, 'intVal') === '16', '+1 秒');
  await p.dispatchEvent('#intPlus', 'pointerdown', { button: 0 }); await run(p, 420 + 90 * 5 + 20); await p.dispatchEvent('#intPlus', 'pointerup');
  ok(await text(p, 'intVal') === '22', '長按連續 +', await text(p, 'intVal'));
  await run(p, 1000); ok(await text(p, 'intVal') === '22', '放開後停止');
  await p.dispatchEvent('#intPlus', 'pointerdown', { button: 0 }); await run(p, 9000); await p.dispatchEvent('#intPlus', 'pointerup');
  ok(await text(p, 'intVal') === '90', '上限 90', await text(p, 'intVal'));
  await p.dispatchEvent('#intMinus', 'pointerdown', { button: 0 }); await run(p, 9000); await p.dispatchEvent('#intMinus', 'pointerup');
  ok(await text(p, 'intVal') === '5' && await text(p, 'num') === '5', '下限 5', await text(p, 'intVal'));
  await p.dispatchEvent('#rndPlus', 'pointerdown', { button: 0 }); await run(p, 9000); await p.dispatchEvent('#rndPlus', 'pointerup');
  ok(await text(p, 'rndVal') === '99' && await p.locator('#segments path').count() === 99, '輪數上限 99');
  ok(await text(p, 'totalHint') === '總時間 8:15', '總時間 5×99', await text(p, 'totalHint'));
  await p.click('#dial');
  await p.keyboard.press('Space'); ok((await st(p)).mode === 'running', '空白鍵開始');
  await run(p, 5200);
  ok((await ev(p, 'tick')).length === 3 && (await st(p)).round === 2, '5 秒間隔也有預告音', await ev(p, 'tick'));
  await p.keyboard.press('Space'); ok((await st(p)).mode === 'paused', '空白鍵暫停');
  await p.keyboard.press('Space'); ok((await st(p)).mode === 'running', '空白鍵繼續');
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  console.log('T10 料理紀錄');
  p = await open(browser, () => localStorage.setItem('steak-timer:v2:settings', JSON.stringify({ rounds: 2, mode: 'cue' })));
  await p.click('#historyBtn'); await run(p, 500);
  ok(await p.isVisible('#histEmpty') && await p.isDisabled('#csvBtn'), '空狀態');
  await p.keyboard.press('Escape'); await run(p, 500);
  await p.click('#startBtn'); await run(p, 30200);
  ok((await st(p)).mode === 'done', '完成一次');
  await p.click('#logBtn'); await run(p, 500);
  ok(await p.isVisible('#editorSheet') && (await text(p, 'edSummary')).includes('每 15 秒 × 2 輪 · 0:30'), '編輯頁摘要', await text(p, 'edSummary'));
  await p.click('#edCuts .chip:has-text("肋眼")');
  await p.click('#edThickPlus'); await p.click('#edThickPlus');
  ok(await text(p, 'edThick') === '2.5', '厚度 2.5', await text(p, 'edThick'));
  await p.click('#edDoneness .chip:has-text("五分")');
  await p.click('#edStars .star:nth-child(4)');
  ok(await p.locator('#edStars .star.on').count() === 4, '四顆星');
  await p.fill('#edNote', '鑄鐵鍋、大火');
  await p.click('#edSave'); await run(p, 500);
  r = await recs(p); ok(r[0].cut === '肋眼' && r[0].thicknessCm === 2.5 && r[0].doneness === '五分' && r[0].rating === 4 && r[0].note === '鑄鐵鍋、大火', '已儲存', r[0]);
  // 第二筆：自訂部位
  await p.click('#againBtn'); await run(p, 30200); await p.click('#logBtn'); await run(p, 500);
  await p.click('#edCuts .chip.add'); await p.fill('#edCutCustom', '戰斧'); await p.click('#edStars .star:nth-child(5)'); await p.click('#edSave'); await run(p, 500);
  await p.click('#historyBtn'); await run(p, 500);
  ok(await p.locator('#histList .rec').count() === 2 && await text(p, 'histCount') === '共 2 筆', '兩筆紀錄');
  ok((await p.locator('#histList .rec').first().textContent()).includes('戰斧') && (await p.locator('#histList .rec').first().textContent()).includes('★★★★★'), '最新在最上面', await p.locator('#histList .rec').first().textContent());
  ok(await p.locator('#bestList .best-row').count() === 2 && (await p.locator('#bestList .best-row').first().textContent()).includes('戰斧'), '最高評分排序', await p.locator('#bestList').textContent());
  await p.locator('#histList .rec').first().click(); await run(p, 500);
  ok(await p.locator('#edCuts .chip:has-text("戰斧")').getAttribute('aria-pressed') === 'true', '自訂部位成為選項');
  await p.click('#edDelete'); await run(p, 400); await p.click('#cfOk'); await run(p, 600);
  ok((await recs(p)).length === 1 && await p.locator('#histList .rec').count() === 1, '刪除一筆');
  // CSV
  const csv = await p.evaluate(() => window.SteakTimer.store.records.toCSV());
  ok(csv.charCodeAt(0) === 0xFEFF && csv.includes('2026-11-28,18:00,肋眼,2.5,15,2,2,30,0,自動完成,五分,4,鑄鐵鍋、大火'), 'CSV 內容', csv);
  // 備份還原 + 惡意內容
  const json = await p.evaluate(() => window.SteakTimer.store.records.toJSON());
  const evil = JSON.stringify({ records: [...JSON.parse(json).records,
    { id: 'x1', startedAt: '2026-11-01T10:00:00Z', intervalSec: 20, roundsDone: 10, activeSec: 200, cut: '<img src=x onerror=window.__xss=1>', rating: 9, note: '=cmd|calc', thicknessCm: 99 },
    { startedAt: 'not-a-date' }, 'junk'] });
  const res = await p.evaluate((t) => window.SteakTimer.store.records.importJSON(t), evil);
  ok(res.added === 1 && res.skipped === 3, '還原：新增 1、略過 3（重複＋無效）', res);
  await p.keyboard.press('Escape'); await run(p, 500); await p.click('#historyBtn'); await run(p, 500);
  ok(await p.evaluate(() => !window.__xss && document.querySelectorAll('#histList img').length === 0), '惡意內容不會被當成 HTML 執行');
  r = await recs(p); const x = r.find((q) => q.id === 'x1');
  ok(x.rating === 5 && x.thicknessCm === 10 && x.cut.length <= 20, '匯入資料被限制在合法範圍', x);
  ok((await p.evaluate(() => window.SteakTimer.store.records.toCSV())).includes("'=cmd|calc"), 'CSV 公式注入防護');
  let bad = await p.evaluate(() => { try { window.SteakTimer.store.records.importJSON('{"a":1}'); return 'no-throw'; } catch (e) { return e.message; } });
  ok(bad === '備份檔格式不正確', '無效備份檔會報錯', bad);
  // 套用設定
  await p.locator('#bestList .best-row').first().click(); await run(p, 600);
  ok(await text(p, 'intVal') === '20' && await text(p, 'rndVal') === '10' && await text(p, 'num') === '20' && (await st(p)).mode === 'idle' && !(await p.isVisible('#historySheet')), '套用設定並回到待機', [await text(p, 'intVal'), await text(p, 'rndVal')]);
  await p.reload(); ok((await recs(p)).length === 2, '重新載入後紀錄仍在');
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  console.log('T11 匯出與還原（實際點擊按鈕）');
  const fs = require('fs');
  p = await open(browser, () => {
    if (localStorage.getItem('steak-timer:v2:records')) return;
    localStorage.setItem('steak-timer:v2:records', JSON.stringify([
      { id: 'a1', startedAt: '2026-11-20T10:30:00.000Z', intervalSec: 15, roundsPlanned: 20, roundsDone: 20, activeSec: 300, cut: '肋眼', thicknessCm: 2.5, doneness: '五分', rating: 4, note: '含,逗號 與 "引號"' },
      { id: 'a2', startedAt: '2026-11-22T11:00:00.000Z', intervalSec: 20, roundsPlanned: null, roundsDone: 9, activeSec: 185, endedBy: 'manual' },
    ]));
  });
  await p.click('#historyBtn'); await run(p, 500);
  ok(await p.locator('#histList .rec').count() === 2, '讀到既有紀錄');
  let [dl] = await Promise.all([p.waitForEvent('download'), p.click('#csvBtn')]);
  let body = fs.readFileSync(await dl.path(), 'utf8');
  ok(/^steak-log-\d{8}\.csv$/.test(dl.suggestedFilename()), 'CSV 檔名', dl.suggestedFilename());
  ok(body.charCodeAt(0) === 0xFEFF && body.split('\r\n')[0].slice(1) === '日期,時間,部位,厚度(cm),間隔(秒),完成輪數,設定輪數,計時(秒),暫停(秒),結束方式,熟度,評分,備註', 'CSV 標題列（含 BOM）', body.split('\r\n')[0]);
  const QUOTED = '"含,逗號 與 ' + '""引號""' + '"'; // 含逗號的欄位要加引號，欄位內的引號要寫兩次
  ok(body.includes(',無限,185,0,手動結束,,,') && body.includes(QUOTED), 'CSV 內容與跳脫', body);
  [dl] = await Promise.all([p.waitForEvent('download'), p.click('#backupBtn')]);
  const backup = JSON.parse(fs.readFileSync(await dl.path(), 'utf8'));
  ok(/^steak-backup-\d{8}\.json$/.test(dl.suggestedFilename()) && backup.app === 'steak-timer' && backup.records.length === 2, '備份檔', dl.suggestedFilename());
  backup.records.push({ id: 'b9', startedAt: '2026-11-25T12:00:00.000Z', intervalSec: 15, roundsDone: 18, activeSec: 270, cut: '菲力', rating: 5 });
  await p.setInputFiles('#restoreFile', { name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
  await p.waitForFunction(() => document.querySelectorAll('#histList .rec').length === 3);
  ok((await text(p, 'toast')).startsWith('已還原 1 筆，略過 2 筆'), '還原：新增 1、略過 2', await text(p, 'toast'));
  await p.setInputFiles('#restoreFile', { name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('這不是 JSON') });
  await p.waitForFunction(() => document.getElementById('toast').textContent.includes('不是有效的備份檔'));
  ok(await p.locator('#histList .rec').count() === 3, '無效檔案不影響現有紀錄');
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  console.log('T12 iPhone 輸出模式與靜音提醒');
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
  const FAKE_SESSION = () => {
    // 模擬 iPhone 才有的 navigator.audioSession，記錄程式把輸出模式設成什麼
    const session = { state: 'inactive', addEventListener() {} };
    let type = 'auto';
    Object.defineProperty(session, 'type', { get: () => type, set: (v) => { type = v; } });
    Object.defineProperty(Navigator.prototype, 'audioSession', { configurable: true, get: () => session });
  };
  const sessionNow = (pg) => pg.evaluate(() => navigator.audioSession.type);
  p = await open(browser, FAKE_SESSION, { userAgent: IPHONE });
  ok(await sessionNow(p) === 'auto', '按下按鈕前不更動輸出模式');
  await p.click('#startBtn');
  ok(await sessionNow(p) === 'playback', '預設：不受靜音模式影響的 playback', await sessionNow(p));
  await p.click('#pauseBtn');
  await p.click('#settingsBtn'); await run(p, 500);
  ok(await p.isVisible('#mutedRow') && !(await p.isVisible('#muteHint')), '顯示「靜音模式下仍發出聲音」，預設不需要提醒');
  await p.click('#swMuted');
  ok(await sessionNow(p) === 'ambient' && await p.isVisible('#muteHint') && (await text(p, 'muteHint')).includes('手機開著靜音模式時'), '關閉後改用 ambient 並顯示提醒', [await sessionNow(p), await text(p, 'muteHint')]);
  await p.click('#modeSeg [data-mode=cue]');
  ok(await sessionNow(p) === 'ambient', '切換提示方式不影響輸出模式');
  await p.click('#swMuted');
  ok(await sessionNow(p) === 'playback' && !(await p.isVisible('#muteHint')), '再打開 → playback，提醒消失');
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();
  // 網址參數可強制指定（除錯用）；非 iPhone 不顯示提醒
  p = await open(browser, FAKE_SESSION, { query: '?session=ambient' });
  await p.click('#startBtn');
  ok(await sessionNow(p) === 'ambient', '網址 ?session=ambient 可強制指定', await sessionNow(p));
  await p.click('#pauseBtn'); await p.click('#settingsBtn'); await run(p, 500);
  ok(!(await p.isVisible('#muteHint')), '非 iPhone 不顯示靜音提醒');
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  console.log('T13 聲音檢查與診斷資訊');
  p = await open(browser, null, { permissions: ['clipboard-read', 'clipboard-write'] });
  await p.click('#settingsBtn'); await run(p, 500);
  ok(!(await p.isVisible('#muteHint')) && !(await p.isVisible('#mutedRow')), '不支援的裝置不顯示靜音相關選項');
  await p.click('#diag summary');
  await p.waitForFunction(() => document.getElementById('diagText').textContent.length > 0);
  ok((await text(p, 'diagText')).includes('音訊：尚未啟用'), '尚未啟用時的診斷', (await text(p, 'diagText')).slice(0, 60));
  await p.click('#cueTest');
  ok((await ev(p, 'preview')).slice(-1)[0].a.join() === 'cue,beep', '測試提示聲');
  await p.waitForFunction(() => window.SteakTimer.audio.diagnostics().includes('音訊狀態 → running'));
  await run(p, 1100);
  let diag = await text(p, 'diagText');
  ok(/音訊：running，\d+ Hz/.test(diag) && diag.includes('試聽 beep') && diag.includes('設定：both／beep／fanfare'), '診斷資訊內容', diag.slice(0, 300));
  await p.click('#diagCopy'); await p.waitForFunction(() => document.getElementById('toast').textContent.length > 0);
  const toastText = await text(p, 'toast');
  if (toastText.includes('已複製')) ok((await p.evaluate(() => navigator.clipboard.readText())).includes('── 紀錄'), '複製診斷資訊到剪貼簿');
  else ok(toastText.includes('截圖'), '無法複製時提示截圖', toastText);
  await p.keyboard.press('Escape'); await run(p, 500);
  await p.click('#startBtn'); await run(p, 16300); await p.click('#pauseBtn');
  diag = await p.evaluate(() => window.SteakTimer.audio.diagnostics());
  const order = ['開始計時：每 15 秒 × 20 輪，提示方式 both', '語音「開始」', '語音結束', '開始短音', '提示聲 beep', '語音「翻面，第 1 次」', '語音結束', '暫停'];
  let at = -1; const inOrder = order.every((s) => { at = diag.indexOf(s, at + 1); return at >= 0; });
  ok(inOrder, '診斷紀錄依序記下完整的事件', diag.split('\n').slice(7));
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  console.log('T14 語音與提示聲輪流使用輸出');
  const CAPTURE_CTX = () => {
    // 攔截 AudioContext，讓測試可以觀察（與從外部暫停）提示聲的管道
    const Real = window.AudioContext; window.__ctxs = []; window.__states = [];
    window.AudioContext = function (...args) {
      const c = new Real(...args); window.__ctxs.push(c);
      c.addEventListener('statechange', () => window.__states.push(c.state));
      return c;
    };
    window.AudioContext.prototype = Real.prototype;
  };
  const ctxIs = (pg, state) => pg.waitForFunction((s) => window.__ctxs[0] && window.__ctxs[0].state === s, state, { timeout: 4000 }).then(() => true, () => false);
  p = await open(browser, CAPTURE_CTX);
  await p.click('#startBtn');
  ok(await ctxIs(p, 'suspended'), '語音「開始」期間：提示聲的管道暫停');
  await run(p, 400); // 語音講完
  ok((await ev(p, 'blip')).length === 0, '講完後還要等 0.2 秒才拿回輸出');
  await run(p, 250);
  ok(await ctxIs(p, 'running'), '語音講完：提示聲的管道重新啟動');
  ok((await ev(p, 'blip')).length === 1, '重新啟動後才響開始短音');
  await runTo(p, 15000 + 620 + 20);
  ok((await ev(p, 'cue')).length === 1 && (await spoken(p)).length === 2, '第一輪：提示聲之後接語音');
  ok(await ctxIs(p, 'suspended'), '語音「翻面」期間：再次暫停');
  await run(p, 650);
  ok(await ctxIs(p, 'running'), '語音講完：再次重新啟動（第二輪之後才有聲音）');
  // 提示聲要響的時候語音還沒講完 → 提示聲優先拿回輸出
  await runTo(p, 30000 + 620 + 20);
  ok(await ctxIs(p, 'suspended'), '第二輪語音期間暫停');
  await p.evaluate(() => window.SteakTimer.audio.tick(0));
  ok(await ctxIs(p, 'running'), '語音還在講時有提示聲要響：立刻拿回輸出');
  // 模擬被系統中斷（例如來電）：計時中會自動恢復
  await run(p, 3000);
  await p.evaluate(() => window.__ctxs[0].suspend());
  ok(await ctxIs(p, 'suspended'), '已模擬系統中斷');
  await run(p, 400);
  ok(await ctxIs(p, 'running'), '計時中自動恢復');
  await p.click('#pauseBtn'); await p.evaluate(() => window.__ctxs[0].suspend()); await run(p, 1500);
  ok(await p.evaluate(() => window.__ctxs[0].state) === 'suspended', '暫停計時後不主動恢復');
  await p.click('#resumeBtn');
  ok(await ctxIs(p, 'running'), '按「繼續」後恢復');
  // 管道明明在運作中，按按鈕時也會「重新接上」一次（暫停再啟動），用來救回「顯示運作中卻沒聲音」的狀況
  await run(p, 500);
  const before = await p.evaluate(() => window.__states.length);
  await p.click('#pauseBtn'); await p.click('#resumeBtn');
  await p.waitForFunction((n) => window.__states.length >= n + 2 && window.__ctxs[0].state === 'running', before, { timeout: 4000 }).then(() => ok(true, '運作中按下按鈕：重新接上輸出'), () => ok(false, '運作中按下按鈕：重新接上輸出'));
  ok((await p.evaluate((n) => window.__states.slice(n).join(), before)) === 'suspended,running', '重新接上＝暫停一次再啟動一次', await p.evaluate((n) => window.__states.slice(n), before));
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();
  // 保險機制：語音沒有回報「講完」
  p = await open(browser, () => {
    window.__noEnd = true;
    const Real = window.AudioContext; window.__ctxs = [];
    window.AudioContext = function (...args) { const c = new Real(...args); window.__ctxs.push(c); return c; };
    window.AudioContext.prototype = Real.prototype;
  });
  await p.click('#startBtn');
  ok(await ctxIs(p, 'suspended'), '語音期間暫停');
  await run(p, 1000);
  ok(await p.evaluate(() => window.__ctxs[0].state) === 'suspended', '預估的講話時間內不搶輸出');
  await run(p, 800);
  ok(await ctxIs(p, 'running'), '語音沒有回報講完：超過預估時間後自行恢復');
  ok((await p.evaluate(() => window.SteakTimer.audio.diagnostics())).includes('語音沒有回報講完，自行恢復音訊'), '診斷紀錄有記下這件事');
  await runTo(p, 15100);
  ok((await ev(p, 'cue')).length === 1 && await p.evaluate(() => window.__ctxs[0].state) === 'running', '之後的提示聲照常');
  ok(p.errs.length === 0, '無錯誤', p.errs); await p.context().close();

  await browser.close();
  console.log(`\n結果：${passed} 項通過，${failed} 項失敗`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('測試程式錯誤:', e); process.exit(2); });
