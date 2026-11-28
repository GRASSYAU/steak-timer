/* 真實時鐘整合測試
 *
 * 用真實時間跑兩輪，並在音訊輸出端接一個分析器，量測聲音「實際響起」的時刻。
 *   情境一：只有提示聲（5 秒 × 2 輪）。
 *   情境二：提示聲＋語音（6 秒 × 2 輪）。語音是真正的語音檔，和提示聲走同一條管道，
 *           所以可以量到它是不是緊接在提示聲之後。
 */
const { chromium } = require('playwright');

const URL = process.env.BASE_URL || 'http://localhost:8765/steak-timer/';

/** 在頁面載入前執行：任何節點接到「輸出端」時，同時接到分析器，記錄每次聲音開始的時刻 */
const PROBE = () => {
  window.__onsets = [];
  window.__soundErr = [];
  const origConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (target, ...rest) {
    if (target instanceof AudioDestinationNode && !window.__an) {
      const an = target.context.createAnalyser();
      an.fftSize = 512;
      window.__an = an;
      window.__ctx = target.context;
      window.__states = [];
      target.context.addEventListener('statechange', () => window.__states.push(target.context.state));
      const buf = new Float32Array(an.fftSize);
      let loud = false;
      setInterval(() => {
        if (target.context.state !== 'running') { loud = false; return; }
        an.getFloatTimeDomainData(buf);
        let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v));
        if (peak > 0.03 && !loud) {
          loud = true;
          window.__onsets.push(Math.round(performance.now() - window.__start));
        }
        if (peak < 0.004) loud = false;
      }, 4);
    }
    if (target instanceof AudioDestinationNode && window.__an) origConnect.call(this, window.__an);
    return origConnect.call(this, target, ...rest);
  };
};

async function scenario(browser, name, settings, expected, checks) {
  console.log(`\n【${name}】`);
  const ctx = await browser.newContext({ viewport: { width: 393, height: 852 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.addInitScript(PROBE);
  await page.addInitScript((s) => {
    localStorage.setItem('steak-timer:v2:settings', JSON.stringify(s));
  }, settings);
  await page.goto(URL);
  if (settings.mode !== 'cue') {
    await page.waitForFunction(() => window.SteakTimer.audio.voiceStatus() === 'ready', null, { timeout: 15000 });
  }
  await page.evaluate(() => {
    // 音效合成時若丟出錯誤（平常會被程式吞掉），在這裡記下來
    const L = window.SteakTimer.sounds;
    [...L.cues, ...L.finishes, L.tick, L.start, L.end].forEach((s) => {
      const orig = s.play;
      s.play = function (...args) {
        try { return orig.apply(this, args); } catch (e) { window.__soundErr.push(`${s.id}: ${e.message}`); throw e; }
      };
    });
    document.getElementById('startBtn').addEventListener('click', () => { window.__start = performance.now(); }, true);
  });
  await page.click('#startBtn');
  await page.waitForTimeout(settings.interval * settings.rounds * 1000 + 1500);
  const r = await page.evaluate(() => ({
    onsets: window.__onsets, soundErr: window.__soundErr, states: window.__states,
    state: window.__ctx && window.__ctx.state, mode: window.SteakTimer.debug.state.mode,
    log: window.SteakTimer.audio.diagnostics().split('\n').slice(7),
  }));
  console.log(`  聲音實際響起的時刻（毫秒）：${r.onsets.join(', ')}`);

  let failed = 0;
  const ok = (cond, label) => {
    console.log(`  ${cond ? '✓' : '✗ FAIL:'} ${label}`);
    if (!cond) failed += 1;
  };
  ok(r.soundErr.length === 0 && errs.length === 0, `沒有錯誤 ${JSON.stringify(r.soundErr.concat(errs))}`);
  ok(r.mode === 'done', '兩輪跑完');
  ok(r.state === 'running' && !r.states.includes('suspended'), `音訊全程沒有被暫停過 ${JSON.stringify(r.states)}`);
  expected.forEach(([want, what]) => {
    const hit = r.onsets.find((t) => Math.abs(t - want) <= 80);
    ok(hit !== undefined, `${what}：預期 ${want} ms${hit === undefined ? ' 沒有聲音' : `，實際 ${hit}（誤差 ${hit - want}）`}`);
  });
  const stats = r.log.filter((line) => line.includes('輪：提前'));
  ok(stats.length === settings.rounds, `每一輪都有一行量測紀錄（${stats.length} 行）`);
  stats.forEach((line) => console.log(`      ${line}`));
  checks(r, ok); // 注意：不能寫成 failed += checks(...)，那會把 ok() 在裡面累計的失敗次數蓋掉
  if (failed) console.log('  診斷紀錄：\n    ' + r.log.join('\n    '));
  await ctx.close();
  return failed;
}

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  let failed = 0;

  failed += await scenario(browser, '只有提示聲', { interval: 5, rounds: 2, mode: 'cue' },
    [[2000, '預告音'], [3000, '預告音'], [4000, '預告音'], [5000, '提示聲'], [7000, '預告音'], [8000, '預告音'], [9000, '預告音'], [10000, '結束音樂']],
    (r, ok) => {
      ok(r.onsets.some((t) => t < 200), '按下開始立刻有短音');
      ok(!r.onsets.some((t) => t > 5650 && t < 6900), '提示聲之後沒有語音');
    });

  failed += await scenario(browser, '提示聲＋語音（同一條管道）', { interval: 6, rounds: 2, mode: 'both' },
    [[3000, '預告音'], [4000, '預告音'], [5000, '預告音'], [6000, '提示聲'], [9000, '預告音'], [10000, '預告音'], [11000, '預告音'], [12000, '結束音樂']],
    (r, ok) => {
      ok(r.onsets.some((t) => t < 200), '按下開始立刻有短音');
      ok(r.onsets.some((t) => t > 380 && t < 700), '短音之後接語音「開始計時」');
      // 提示聲「電子嗶聲」響完需要 0.62 秒，語音排在那之後（語音檔開頭另有約 0.05 秒的緩衝）
      const voice = r.onsets.find((t) => t > 6560 && t < 6860);
      ok(voice !== undefined, `提示聲之後緊接語音「翻面，最後一輪」${voice === undefined ? '（沒有量到）' : `：實際 ${voice} ms`}`);
      ok(!r.log.some((line) => line.includes('語音沒有播出')), '語音都有播出');
    });

  await browser.close();
  console.log(failed ? `\n結果：${failed} 項失敗` : '\n結果：全部通過');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
