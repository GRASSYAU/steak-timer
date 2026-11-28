/* 語音包測試：實際下載並解碼每個語音檔，確認位置表裡的每一句都對得上
 *
 *   - 每一句的範圍內真的有聲音
 *   - 每一句的前後是空白（代表位置表沒有對歪、不會播到隔壁那一句）
 *   - 沒有破音
 */
const { chromium } = require('playwright');

const URL = process.env.BASE_URL || 'http://localhost:8765/steak-timer/';

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(URL);

  const report = await page.evaluate(async () => {
    const packs = window.SteakTimer.voicePacks;
    const out = [];
    for (const [id, pack] of Object.entries(packs)) {
      const bytes = await (await fetch(pack.file)).arrayBuffer();
      const size = bytes.byteLength;
      const buffer = await new OfflineAudioContext(1, 1, 22050).decodeAudioData(bytes);
      const data = buffer.getChannelData(0);
      const sr = buffer.sampleRate;
      const rms = (from, to) => {
        const a = Math.max(0, Math.floor(from * sr));
        const b = Math.min(data.length, Math.floor(to * sr));
        let sum = 0;
        for (let i = a; i < b; i++) sum += data[i] * data[i];
        return Math.sqrt(sum / Math.max(1, b - a));
      };
      let peak = 0;
      for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
      const problems = [];
      const ids = Object.keys(pack.segs);
      ids.forEach((seg) => {
        const [start, dur] = pack.segs[seg];
        if (rms(start, start + dur) < 0.04) problems.push(`${seg} 沒有聲音`);
        if (rms(start - 0.13, start - 0.06) > 0.004) problems.push(`${seg} 前面不是空白`);
        if (rms(start + dur + 0.08, start + dur + 0.15) > 0.004) problems.push(`${seg} 後面不是空白`);
        if (start + dur > buffer.duration) problems.push(`${seg} 超出檔案長度`);
      });
      const expected = ['start', 'done', 'left2', 'last', 'flip'].concat(
        Array.from({ length: 99 }, (_, i) => `n${String(i + 1).padStart(3, '0')}`));
      const missing = expected.filter((seg) => !pack.segs[seg]);
      if (missing.length) problems.push(`缺少句子：${missing.join(' ')}`);
      if (peak >= 0.99) problems.push(`峰值 ${peak.toFixed(2)}，可能破音`);
      out.push({ id, name: pack.name, count: ids.length, seconds: Math.round(buffer.duration), kb: Math.round(size / 1024), peak: +peak.toFixed(2), problems });
    }
    return out;
  });

  let failed = 0;
  report.forEach((r) => {
    console.log(`  ${r.problems.length ? '✗ FAIL:' : '✓'} ${r.id}（${r.name}）：${r.count} 句，${r.seconds} 秒，${r.kb} KB，峰值 ${r.peak}`);
    r.problems.slice(0, 10).forEach((p) => console.log(`      ${p}`));
    if (r.problems.length) failed += 1;
  });
  if (!report.length) {
    console.log('  ✗ FAIL: 沒有任何語音包');
    failed += 1;
  }
  if (errs.length) console.log('  頁面錯誤：', errs);
  console.log(failed || errs.length ? '\n結果：語音包有問題' : '\n結果：全部通過');
  await browser.close();
  process.exit(failed || errs.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
