/* 音效庫
 *
 * 所有聲音都用 Web Audio API（瀏覽器內建的音訊合成介面）即時產生，不需要任何音檔。
 * 每個音效是一個物件：{ id, name, desc, dur, gap, play(ctx, dest, t) }
 *   ctx  — AudioContext（音訊環境）
 *   dest — 聲音要送往的節點
 *   t    — 開始時間（以 ctx.currentTime 為時間軸，單位：秒）
 *   dur  — 音效總長度（秒）
 *   gap  — 提示聲專用：響完主要部分所需的秒數，語音播報會等這段時間再開始
 *
 * 想新增音效：照下面的格式在 CUES 或 FINISHES 陣列加一個物件即可，設定頁會自動出現。
 */
(function () {
  'use strict';

  const ST = (window.SteakTimer = window.SteakTimer || {});

  /** 音名 → 頻率（Hz）。數字是八度，C6 約 1047 Hz。手機喇叭在 1–4 kHz 最響，所以旋律都放在高音域。 */
  const N = {
    C5: 523.25, F5: 698.46, G5: 783.99,
    C6: 1046.5, D6: 1174.66, E6: 1318.51, G6: 1567.98, A6: 1760, B6: 1975.53,
    C7: 2093, E7: 2637.02, F7: 2793.83,
  };

  // ---------- 發聲元件 ----------

  /** 單一音符：振盪器 + 音量包絡（淡入 → 持續 → 淡出）。slideTo 可讓音高滑到另一個頻率。 */
  function tone(ctx, dest, o) {
    const type = o.type || 'square';
    const vol = o.vol == null ? 0.5 : o.vol;
    const attack = o.attack == null ? 0.004 : o.attack;
    const release = o.release == null ? 0.03 : o.release;
    const t = o.t;
    const end = t + o.dur;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(o.freq, t);
    if (o.slideTo) osc.frequency.exponentialRampToValueAtTime(o.slideTo, end);
    if (o.detune) osc.detune.setValueAtTime(o.detune, t);

    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(vol, t + attack);
    gain.gain.setValueAtTime(vol, Math.max(t + attack, end - release));
    gain.gain.linearRampToValueAtTime(0, end);

    osc.connect(gain);
    gain.connect(dest);
    osc.start(t);
    osc.stop(end + 0.02);
  }

  /** 泛音表：[頻率倍數, 相對音量, 相對餘音長度] */
  const GLOCK = [[1, 1, 1], [2.76, 0.34, 0.45], [5.4, 0.14, 0.22]]; // 鐵琴／鈴
  const BOX = [[1, 1, 1], [2, 0.24, 0.5], [3, 0.1, 0.3]];           // 音樂盒

  /** 敲擊類的音：數個正弦泛音同時發聲，各自快速衰減，聽起來像敲金屬 */
  function bell(ctx, dest, o) {
    const partials = o.partials || GLOCK;
    const vol = o.vol == null ? 0.5 : o.vol;
    const dur = o.dur || 1;
    partials.forEach((p) => {
      const freq = o.freq * p[0];
      if (freq > 16000) return;
      const end = o.t + Math.max(0.05, dur * p[2]);
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.setValueAtTime(freq, o.t);
      gain.gain.setValueAtTime(0, o.t);
      gain.gain.linearRampToValueAtTime(vol * p[1], o.t + 0.004);
      gain.gain.exponentialRampToValueAtTime(0.0005, end);
      gain.gain.linearRampToValueAtTime(0, end + 0.01);
      osc.connect(gain);
      gain.connect(dest);
      osc.start(o.t);
      osc.stop(end + 0.03);
    });
  }

  /** 白雜訊（每個音訊環境只產生一次） */
  const noiseCache = new WeakMap();
  function noise(ctx) {
    let buf = noiseCache.get(ctx);
    if (!buf) {
      buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.1), ctx.sampleRate);
      const data = buf.getChannelData(0);
      let seed = 1234567; // 固定種子：每次聽起來都一樣
      for (let i = 0; i < data.length; i++) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        data[i] = seed / 2147483648 - 1;
      }
      noiseCache.set(ctx, buf);
    }
    return buf;
  }

  /** 木魚／木塊的敲擊聲：音高快速下滑的短音 + 一點「喀」的雜訊 */
  function knock(ctx, dest, o) {
    const t = o.t;
    const vol = o.vol == null ? 0.8 : o.vol;
    const freq = o.freq || 1000;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.setValueAtTime(freq * 1.5, t);
    osc.frequency.exponentialRampToValueAtTime(freq, t + 0.025);
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(vol, t + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0005, t + 0.13);
    gain.gain.linearRampToValueAtTime(0, t + 0.14);
    osc.connect(gain);
    gain.connect(dest);
    osc.start(t);
    osc.stop(t + 0.16);

    tone(ctx, dest, { t, freq: freq * 2.4, dur: 0.05, vol: vol * 0.22, type: 'triangle', attack: 0.001, release: 0.045 });

    const src = ctx.createBufferSource();
    const band = ctx.createBiquadFilter();
    const click = ctx.createGain();
    src.buffer = noise(ctx);
    band.type = 'bandpass';
    band.frequency.setValueAtTime(freq * 2.6, t);
    band.Q.setValueAtTime(1.2, t);
    click.gain.setValueAtTime(vol * 0.5, t);
    click.gain.exponentialRampToValueAtTime(0.0005, t + 0.03);
    src.connect(band);
    band.connect(click);
    click.connect(dest);
    src.start(t);
    src.stop(t + 0.04);
  }

  // ---------- 每輪提示聲 ----------
  const CUES = [
    {
      id: 'beep', name: '電子嗶聲', desc: '兩短一長，最響亮，適合吵雜的廚房', dur: 0.56, gap: 0.62,
      play(ctx, dest, t) {
        tone(ctx, dest, { t, freq: N.C7, dur: 0.09, vol: 0.9 });
        tone(ctx, dest, { t: t + 0.15, freq: N.C7, dur: 0.09, vol: 0.9 });
        tone(ctx, dest, { t: t + 0.3, freq: N.F7, dur: 0.24, vol: 0.9 });
      },
    },
    {
      id: 'chirp', name: '上揚哨音', desc: '由低往高掃過的兩聲，辨識度高', dur: 0.4, gap: 0.46,
      play(ctx, dest, t) {
        [0, 0.21].forEach((at) => {
          tone(ctx, dest, { t: t + at, freq: 1100, slideTo: 3000, dur: 0.17, vol: 0.95, type: 'sawtooth', release: 0.02 });
        });
      },
    },
    {
      id: 'ding', name: '清脆叮聲', desc: '鈴聲兩響，聲音較柔和', dur: 1.2, gap: 0.6,
      play(ctx, dest, t) {
        bell(ctx, dest, { t, freq: N.A6, dur: 0.8, vol: 0.62 });
        bell(ctx, dest, { t: t + 0.2, freq: N.A6, dur: 0.95, vol: 0.62 });
      },
    },
    {
      id: 'chime', name: '叮咚', desc: '高低兩個音，像門鈴', dur: 1.5, gap: 0.85,
      play(ctx, dest, t) {
        bell(ctx, dest, { t, freq: N.E6, dur: 1.0, vol: 0.64 });
        bell(ctx, dest, { t: t + 0.3, freq: N.C6, dur: 1.15, vol: 0.64 });
      },
    },
    {
      id: 'wood', name: '木魚', desc: '叩叩叩三聲，短促不刺耳', dur: 0.46, gap: 0.52,
      play(ctx, dest, t) {
        knock(ctx, dest, { t, freq: 1000, vol: 0.62 });
        knock(ctx, dest, { t: t + 0.14, freq: 1000, vol: 0.62 });
        knock(ctx, dest, { t: t + 0.28, freq: 1180, vol: 0.74 });
      },
    },
  ];

  // ---------- 結束音樂（播一次就停） ----------
  const FINISHES = [
    {
      id: 'fanfare', name: '凱旋號角', desc: '嘹亮的號角旋律', dur: 5.0,
      play(ctx, dest, t) {
        // 鋸齒波先過低通濾波器，削掉太刺耳的高頻，聽起來像銅管
        const soften = ctx.createBiquadFilter();
        soften.type = 'lowpass';
        soften.frequency.setValueAtTime(5200, t);
        soften.Q.setValueAtTime(0.7, t);
        soften.connect(dest);

        const beat = 0.16;
        // 每個音用兩個音高略微錯開的振盪器疊在一起，聲音比較厚
        const horn = (freq, at, len, vol, release) => {
          [-6, 6].forEach((detune) => {
            tone(ctx, soften, {
              t: t + at * beat, freq, dur: len * beat, vol: vol / 2,
              type: 'sawtooth', detune, attack: 0.012, release: release || 0.05,
            });
          });
        };
        // 噠噠噠 噠——｜噠噠噠 噠——｜往上爬三個音
        [[N.C6, 0, 0.8], [N.C6, 1, 0.8], [N.C6, 2, 0.8], [N.E6, 3, 2.7],
          [N.E6, 6, 0.8], [N.E6, 7, 0.8], [N.E6, 8, 0.8], [N.G6, 9, 2.7],
          [N.G6, 12, 0.8], [N.A6, 13, 0.8], [N.B6, 14, 0.8]].forEach((n) => horn(n[0], n[1], n[2], 0.88));
        // 結尾：C 大三和弦長音，慢慢淡出
        [[N.C7, 0.48], [N.G6, 0.24], [N.E6, 0.24], [N.C6, 0.24], [N.C5, 0.14]].forEach((n) => {
          horn(n[0], 15, 16, n[1], 1.3);
        });
      },
    },
    {
      id: 'musicbox', name: '音樂盒', desc: '溫和的小旋律', dur: 6.3,
      play(ctx, dest, t) {
        const beat = 0.24;
        const note = (name, at, vol, dur) => {
          bell(ctx, dest, { t: t + at * beat, freq: N[name], dur: dur || 1.1, vol: vol || 0.42, partials: BOX });
        };
        // 主旋律（C 大調五聲音階）
        [['E6', 0], ['G6', 1], ['C7', 2], ['G6', 3], ['A6', 4], ['G6', 5], ['E6', 6],
          ['D6', 8], ['E6', 9], ['G6', 10], ['E6', 11], ['D6', 12], ['C6', 13], ['E6', 14], ['G6', 15]]
          .forEach((n) => note(n[0], n[1]));
        // 低音
        [['C5', 0], ['F5', 4], ['G5', 8], ['G5', 12]].forEach((n) => note(n[0], n[1], 0.2, 1.6));
        // 結尾：長音 + 往上的琶音
        note('C7', 16, 0.36, 2.2);
        note('C6', 16, 0.2, 2.2);
        note('C5', 16, 0.14, 2.2);
        ['C6', 'E6', 'G6', 'C7', 'E7'].forEach((name, i) => {
          bell(ctx, dest, { t: t + 16 * beat + 0.62 + i * 0.085, freq: N[name], dur: 1.5, vol: 0.3, partials: BOX });
        });
      },
    },
    {
      id: 'alarm', name: '電子鬧鈴', desc: '嗶嗶嗶嗶連響五組，最不容易漏聽', dur: 4.6,
      play(ctx, dest, t) {
        for (let group = 0; group < 5; group++) {
          for (let i = 0; i < 4; i++) {
            tone(ctx, dest, { t: t + group + i * 0.125, freq: N.E7, dur: 0.07, vol: 0.9 });
          }
        }
      },
    },
    {
      id: 'bell', name: '服務鈴', desc: '櫃檯按鈴的叮叮聲', dur: 4.9,
      play(ctx, dest, t) {
        [0, 0.42, 0.95, 1.12, 1.29].forEach((at) => {
          bell(ctx, dest, { t: t + at, freq: N.C7, dur: 0.9, vol: 0.5 });
        });
        bell(ctx, dest, { t: t + 1.75, freq: N.C7, dur: 3.0, vol: 0.62 });
      },
    },
  ];

  // ---------- 其他短音 ----------
  /** 最後 3 秒的預告音 */
  const TICK = {
    id: 'tick', dur: 0.08,
    play(ctx, dest, t) {
      tone(ctx, dest, { t, freq: N.G6, dur: 0.055, vol: 0.42, release: 0.02 });
    },
  };
  /** 按下開始：往上兩個音 */
  const START = {
    id: 'start', dur: 0.28,
    play(ctx, dest, t) {
      tone(ctx, dest, { t, freq: N.C6, dur: 0.09, vol: 0.7, type: 'triangle' });
      tone(ctx, dest, { t: t + 0.1, freq: N.G6, dur: 0.16, vol: 0.7, type: 'triangle' });
    },
  };
  /** 手動結束：往下兩個音 */
  const END = {
    id: 'end', dur: 0.32,
    play(ctx, dest, t) {
      tone(ctx, dest, { t, freq: N.G6, dur: 0.09, vol: 0.7, type: 'triangle' });
      tone(ctx, dest, { t: t + 0.1, freq: N.C6, dur: 0.2, vol: 0.7, type: 'triangle' });
    },
  };

  ST.sounds = {
    cues: CUES,
    finishes: FINISHES,
    tick: TICK,
    start: START,
    end: END,
    /** 依 id 取得提示聲；找不到（例如舊設定）就用第一個 */
    cue(id) {
      return CUES.find((s) => s.id === id) || CUES[0];
    },
    finish(id) {
      return FINISHES.find((s) => s.id === id) || FINISHES[0];
    },
  };
})();
