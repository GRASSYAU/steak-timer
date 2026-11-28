/* 真實時鐘整合測試
 *
 * 用真實時間跑一次 5 秒 × 2 輪，並在音訊輸出端接一個分析器，
 * 量測聲音「實際響起」的時刻，確認預告音、提示聲、結束音樂都準時。
 */
const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 393, height: 852 } });
  const p = await ctx.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.addInitScript(() => {
    localStorage.setItem('steak-timer:v2:settings', JSON.stringify({ interval: 5, rounds: 2, mode: 'cue' }));
    window.__onsets = []; window.__soundErr = [];
    // 任何節點接到「輸出端」時，同時接到分析器
    const origConnect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (target, ...rest) {
      if (target instanceof AudioDestinationNode && !window.__an) {
        const an = target.context.createAnalyser(); an.fftSize = 512; window.__an = an; window.__ctx = target.context;
        const buf = new Float32Array(an.fftSize); let loud = false;
        setInterval(() => {
          an.getFloatTimeDomainData(buf); let pk = 0; for (const v of buf) pk = Math.max(pk, Math.abs(v));
          const t = performance.now() - window.__start;
          if (pk > 0.03 && !loud) { loud = true; window.__onsets.push({ t: Math.round(t), pk: +pk.toFixed(2) }); }
          if (pk < 0.005) loud = false;
        }, 4);
      }
      if (target instanceof AudioDestinationNode && window.__an) origConnect.call(this, window.__an);
      return origConnect.call(this, target, ...rest);
    };
  });
  await p.goto(process.env.BASE_URL || 'http://localhost:8765/steak-timer/');
  await p.evaluate(() => {
    const L = window.SteakTimer.sounds;
    [...L.cues, ...L.finishes, L.tick, L.start, L.end].forEach((s) => { const o = s.play; s.play = function (...a) { try { return o.apply(this, a); } catch (e) { window.__soundErr.push(s.id + ': ' + e.message); throw e; } }; });
    document.getElementById('startBtn').addEventListener('click', () => { window.__start = performance.now(); }, true);
  });
  await p.click('#startBtn');
  await p.waitForTimeout(11500);
  const r = await p.evaluate(() => ({ onsets: window.__onsets, err: window.__soundErr, state: window.__ctx && window.__ctx.state, mode: window.SteakTimer.debug.state.mode }));
  console.log('AudioContext:', r.state, '| 計時狀態:', r.mode, '| 音效錯誤:', r.err, '| 頁面錯誤:', errs);
  console.log('聲音實際響起的時刻（毫秒，從按下開始起算）:');
  console.log(r.onsets.map(o => o.t).join(', '));
  // 預期：開始短音 ~0；預告音 2000/3000/4000；提示聲 5000(+150,+300)；預告音 7000/8000/9000；結束音樂 10000 起
  const want = [2000, 3000, 4000, 5000, 7000, 8000, 9000, 10000];
  let bad = 0;
  for (const w of want) {
    const hit = r.onsets.find(o => Math.abs(o.t - w) <= 60);
    console.log(`  預期 ${String(w).padStart(5)} ms → ${hit ? '實際 ' + hit.t + ' ms（誤差 ' + (hit.t - w) + '）' : '沒有聲音 ✗'}`);
    if (!hit) bad++;
  }
  await b.close(); process.exit(bad || r.err.length || errs.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
