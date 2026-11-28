/* 音效測試：把每個音效離線合成出來，檢查沒有破音、沒有無聲、長度符合宣告 */
const path = require('path');
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto('about:blank');
  await page.addScriptTag({ path: path.join(__dirname, '..', 'js', 'sounds.js') });

  const rows = await page.evaluate(async () => {
    const L = window.SteakTimer.sounds;
    const all = [...L.cues, ...L.finishes, L.tick, L.start, L.end];
    const out = [];
    for (const s of all) {
      const sr = 44100;
      const lead = 0.05;
      const ctx = new OfflineAudioContext(1, Math.ceil(sr * (s.dur + 1.5)), sr);
      s.play(ctx, ctx.destination, lead);
      const data = (await ctx.startRendering()).getChannelData(0);
      let peak = 0;
      let last = 0;
      for (let i = 0; i < data.length; i++) {
        const a = Math.abs(data[i]);
        if (a > peak) peak = a;
        if (a > 0.003) last = i;
      }
      // 最響的 50 毫秒區段的 RMS，粗略代表聽起來多大聲
      const win = Math.floor(sr * 0.05);
      let loud = 0;
      for (let i = 0; i + win < data.length; i += win) {
        let q = 0;
        for (let j = 0; j < win; j++) q += data[i + j] * data[i + j];
        loud = Math.max(loud, Math.sqrt(q / win));
      }
      out.push({
        id: s.id, 宣告長度: s.dur, 實際結束: +(last / sr - lead).toFixed(2),
        峰值: +peak.toFixed(3), 響度: +loud.toFixed(3), nan: data.some(Number.isNaN),
      });
    }
    return out;
  });

  console.table(rows);
  let failed = 0;
  rows.forEach((r) => {
    const problems = [];
    if (r.nan) problems.push('出現無效數值');
    if (r.峰值 >= 1) problems.push('破音（峰值 ≥ 1）');
    if (r.響度 < 0.1) problems.push('太小聲');
    if (r.實際結束 > r.宣告長度 + 0.05) problems.push('比宣告的長度還長');
    if (problems.length) {
      failed += 1;
      console.log(`  ✗ FAIL: ${r.id} — ${problems.join('、')}`);
    }
  });
  if (errs.length) console.log('頁面錯誤:', errs);
  console.log(`\n結果：${rows.length - failed} 個音效正常，${failed} 個有問題`);
  await browser.close();
  process.exit(failed || errs.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
