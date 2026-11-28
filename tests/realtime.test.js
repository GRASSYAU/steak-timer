/* 真實時鐘整合測試
 *
 * 用真實時間跑 5 秒 × 2 輪，並在音訊輸出端接一個分析器，量測聲音「實際響起」的時刻。
 *   情境一：只有提示聲。
 *   情境二：提示聲＋語音。語音用假的（講 0.6 秒後回報講完），重點是確認
 *           「語音期間暫停、講完重新啟動」的輪流機制不會讓之後的提示聲消失或走音。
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
      const buf = new Float32Array(an.fftSize);
      let loud = false;
      setInterval(() => {
        if (target.context.state !== 'running') { loud = false; return; } // 暫停時分析器的資料是舊的，不採計
        an.getFloatTimeDomainData(buf);
        let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v));
        if (peak > 0.03 && !loud) {
          loud = true;
          window.__onsets.push(Math.round(performance.now() - window.__start));
        }
        if (peak < 0.005) loud = false;
      }, 4);
    }
    if (target instanceof AudioDestinationNode && window.__an) origConnect.call(this, window.__an);
    return origConnect.call(this, target, ...rest);
  };
};

/** 假的語音合成：不出聲，講 0.6 秒後回報講完 */
const FAKE_SPEECH = () => {
  window.__spoken = [];
  window.SpeechSynthesisUtterance = function (text) { this.text = text; };
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: {
    speaking: false, pending: false,
    getVoices() { return [{ name: '美佳', lang: 'zh-TW', voiceURI: 'meijia' }]; },
    speak(u) {
      window.__spoken.push({ text: u.text, at: Math.round(performance.now() - (window.__start || performance.now())) });
      setTimeout(() => { if (u.onend) u.onend({}); }, 600);
    },
    cancel() {}, addEventListener() {},
  } });
};

async function scenario(browser, name, mode, checks) {
  console.log(`\n【${name}】`);
  const ctx = await browser.newContext({ viewport: { width: 393, height: 852 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.addInitScript(PROBE);
  await page.addInitScript(FAKE_SPEECH);
  await page.addInitScript((m) => {
    localStorage.setItem('steak-timer:v2:settings', JSON.stringify({ interval: 5, rounds: 2, mode: m }));
  }, mode);
  await page.goto(URL);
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
  await page.waitForTimeout(11500);
  // 結束音樂還在播的時候按「再煎一塊」：會重新接上輸出，並立刻開始下一場
  const again = await page.evaluate(() => {
    const t = Math.round(performance.now() - window.__start);
    document.getElementById('againBtn').click();
    return t;
  });
  await page.waitForTimeout(1700);
  const r = await page.evaluate(() => ({
    again: 0,
    onsets: window.__onsets, spoken: window.__spoken, soundErr: window.__soundErr,
    state: window.__ctx && window.__ctx.state, mode: window.SteakTimer.debug.state.mode,
    log: window.SteakTimer.audio.diagnostics().split('\n').slice(7),
  }));
  console.log(`  聲音實際響起的時刻（毫秒）：${r.onsets.join(', ')}`);
  if (r.spoken.length) console.log(`  語音：${r.spoken.map((s) => `${s.text}@${s.at}`).join('、')}`);

  let failed = 0;
  const ok = (cond, label) => {
    console.log(`  ${cond ? '✓' : '✗ FAIL:'} ${label}`);
    if (!cond) failed += 1;
  };
  r.again = again;
  ok(r.soundErr.length === 0 && errs.length === 0, `沒有錯誤 ${JSON.stringify(r.soundErr.concat(errs))}`);
  ok(r.mode === 'running', '兩輪跑完後，按「再煎一塊」開始下一場');
  // 預告音 2/3/4 秒、提示聲 5 秒、預告音 7/8/9 秒、結束音樂 10 秒
  [2000, 3000, 4000, 5000, 7000, 8000, 9000, 10000].forEach((want) => {
    const hit = r.onsets.find((t) => Math.abs(t - want) <= 80);
    ok(hit !== undefined, `預期 ${want} ms 有聲音${hit === undefined ? '' : `（實際 ${hit}，誤差 ${hit - want}）`}`);
  });
  checks(r, ok); // 注意：不能寫成 failed += checks(...)，那會把 ok() 在裡面累計的失敗次數蓋掉
  if (failed) console.log('  診斷紀錄：\n    ' + r.log.join('\n    '));
  await ctx.close();
  return failed;
}

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  let failed = 0;

  failed += await scenario(browser, '只有提示聲', 'cue', (r, ok) => {
    ok(r.onsets.some((t) => t < 200), '按下開始立刻有短音');
    ok(r.spoken.length === 0, '沒有語音');
    // 這時結束音樂的尾音還在，量不出短音的起點，所以改看診斷紀錄：短音有排入、而且沒有被放棄
    const second = r.log.slice(r.log.map((line) => line.includes('開始計時')).lastIndexOf(true));
    ok(second.some((line) => line.includes('開始短音')) && !second.some((line) => line.includes('沒有播出')) && r.state === 'running',
      `第二場：重新接上輸出後短音照常 ${JSON.stringify(second)}`);
  });

  failed += await scenario(browser, '提示聲＋語音（輪流使用輸出）', 'both', (r, ok) => {
    ok(r.spoken.length >= 2 && r.spoken[0].text === '開始' && r.spoken[1].text === '翻面，最後一輪', `語音內容與順序 ${JSON.stringify(r.spoken.map((s) => s.text))}`);
    ok(r.onsets.some((t) => t >= 700 && t <= 1500), '「開始」講完後才有短音');
    ok(!r.onsets.some((t) => t < 600), '「開始」講話期間沒有提示聲');
    ok(!r.onsets.some((t) => t > 5700 && t < 6350), '「翻面」講話期間沒有提示聲');
    ok(r.onsets.some((t) => t > r.again + 700 && t < r.again + 1500), `第二場：「開始」講完後短音照常（按下時 ${r.again} ms）`);
  });

  await browser.close();
  console.log(failed ? `\n結果：${failed} 項失敗` : '\n結果：全部通過');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
