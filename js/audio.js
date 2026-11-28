/* 音訊引擎：負責「什麼時候、用多大聲」把聲音播出來
 *
 *  - 管理 AudioContext（音訊環境）。瀏覽器規定必須由使用者點擊才能啟用，所以每個按鈕都會先呼叫 unlock()。
 *  - 提示聲音量、iPhone 靜音開關的處理。
 *  - 語音播報：使用瀏覽器內建的 Speech Synthesis（語音合成），聲音來自手機系統。
 */
(function () {
  'use strict';

  const ST = window.SteakTimer;
  const S = ST.store.settings;
  const L = ST.sounds;

  let ctx = null;        // AudioContext，第一次點擊時才建立
  let master = null;     // 總音量節點
  let active = false;    // 計時進行中＝true，從背景回到前景時要主動恢復音訊
  const playing = new Set();

  /** 音量滑桿 0–100 → 實際增益。用平方曲線，滑桿拉起來比較符合耳朵的感受。 */
  function gainOf(percent) {
    const x = Math.min(100, Math.max(0, percent)) / 100;
    return x * x;
  }

  /** iPhone（iOS 16.4 以上）：把音訊類型設成 playback，靜音開關打開時也能發聲。
   *  代價是會中斷其他 App 正在播放的音樂；關閉時改用 ambient，會跟其他聲音混在一起並遵守靜音開關。 */
  function applySession() {
    try {
      if (navigator.audioSession) navigator.audioSession.type = S.playWhenMuted ? 'playback' : 'ambient';
    } catch (_) { /* 不支援就維持瀏覽器預設 */ }
  }

  function resume() {
    if (!ctx || ctx.state === 'running' || ctx.state === 'closed') return;
    try {
      const p = ctx.resume();
      if (p && p.catch) p.catch(() => {});
    } catch (_) { /* 沒有使用者手勢時可能失敗，下次點擊會再試 */ }
  }

  /** 啟用聲音。必須在點擊事件中呼叫。 */
  function unlock() {
    try {
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return false;
        applySession();
        ctx = new AC();
        master = ctx.createGain();
        master.gain.value = gainOf(S.cueVolume);
        master.connect(ctx.destination);
      }
      resume();
      // 播一個聽不見的極短聲音，確保 iPhone 真的打開音訊輸出
      const src = ctx.createBufferSource();
      src.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
      src.connect(ctx.destination);
      src.start(0);
    } catch (_) { /* 沒有音訊功能的環境：靜默略過 */ }
    return !!ctx;
  }

  function setActive(on) {
    active = !!on;
    if (active) resume();
  }

  function drop(item) {
    clearTimeout(item.timer);
    try {
      item.bus.disconnect();
    } catch (_) { /* 已經拆掉了 */ }
    playing.delete(item);
  }

  /** 播放一個音效。delay（秒）可以把聲音精準排在未來的某一刻；group 用來區分「計時用」與「試聽」。 */
  function play(sound, delay, group) {
    if (!ctx || !sound) return;
    resume();
    const wait = Math.max(0.02, delay || 0);
    const bus = ctx.createGain(); // 每個音效一條獨立線路，之後才能單獨停掉
    bus.connect(master);
    try {
      sound.play(ctx, bus, ctx.currentTime + wait);
    } catch (_) { /* 個別音效出錯不影響計時 */ }
    const item = { bus, group: group || 'timer', timer: 0 };
    item.timer = setTimeout(() => drop(item), (wait + sound.dur + 0.4) * 1000); // 播完後拆掉線路
    playing.add(item);
  }

  /** 停止聲音（含已排定但還沒響的）。不指定 group 就全部停止。 */
  function stop(group) {
    if (!ctx) return;
    const now = ctx.currentTime;
    playing.forEach((item) => {
      if (group && item.group !== group) return;
      clearTimeout(item.timer);
      try {
        item.bus.gain.setTargetAtTime(0, now, 0.012); // 很快地淡出，避免「啪」一聲
      } catch (_) { /* 略過 */ }
      item.timer = setTimeout(() => drop(item), 150);
    });
  }

  function applyVolume() {
    if (!ctx || !master) return;
    try {
      master.gain.setTargetAtTime(gainOf(S.cueVolume), ctx.currentTime, 0.02);
    } catch (_) {
      master.gain.value = gainOf(S.cueVolume);
    }
  }

  // ---------- 語音播報 ----------
  const synth = 'speechSynthesis' in window && typeof window.SpeechSynthesisUtterance === 'function'
    ? window.speechSynthesis
    : null;
  let voices = [];        // 可用的中文語音
  let voicesSeen = false; // 系統是否已經回報過語音清單
  let voiceLang = 'zh-TW';
  let speakTimer = 0;
  let lastUtterance = null;

  const langOf = (v) => String(v.lang || '').replace(/_/g, '-').toLowerCase();

  function loadVoices() {
    if (!synth) return;
    let all = [];
    try {
      all = synth.getVoices() || [];
    } catch (_) { /* 略過 */ }
    if (all.length) voicesSeen = true;
    const taiwan = all.filter((v) => /^(zh|cmn)(-hant)?-tw/.test(langOf(v)));
    // 找不到臺灣中文語音時，退而求其次用其他華語語音（排除粵語）
    const mandarin = all.filter((v) => /^(zh|cmn)/.test(langOf(v)) && !/hk|mo|yue/.test(langOf(v)));
    voices = taiwan.length ? taiwan : mandarin;
    voiceLang = taiwan.length || !mandarin.length ? 'zh-TW' : mandarin[0].lang;
    if (typeof api.onvoices === 'function') api.onvoices();
  }

  /** 播報一段文字。delayMs 讓語音等提示聲響完再開始。
   *  iPhone 規定第一次播報必須發生在點擊事件中，所以「開始」與設定頁的試聽都是直接（不延遲）呼叫。 */
  function speak(text, delayMs) {
    if (!synth || !text || S.voiceVolume <= 0) return;
    clearTimeout(speakTimer);
    const say = () => {
      try {
        const u = new window.SpeechSynthesisUtterance(text);
        const chosen = voices.find((v) => v.voiceURI === S.voiceURI);
        if (chosen) {
          u.voice = chosen;
          u.lang = chosen.lang;
        } else {
          u.lang = voiceLang; // 不指定人聲，交給系統用該語言的預設語音
        }
        u.volume = S.voiceVolume / 100;
        u.rate = 1.1;
        u.pitch = 1;
        lastUtterance = u; // 留著參照，避免瀏覽器提早回收而中斷播報
        synth.speak(u);
      } catch (_) { /* 語音失敗不影響計時 */ }
    };
    let busy = false;
    try {
      busy = synth.speaking || synth.pending;
    } catch (_) { /* 略過 */ }
    if (busy) {
      // 上一句還沒講完：先取消，稍等一下再講新的（取消後立刻播報在部分瀏覽器會被吃掉）
      try {
        synth.cancel();
      } catch (_) { /* 略過 */ }
      speakTimer = setTimeout(say, Math.max(delayMs || 0, 90));
    } else if (delayMs > 0) {
      speakTimer = setTimeout(say, delayMs);
    } else {
      say();
    }
  }

  /** 取消還沒講或正在講的語音。沒有在講時不呼叫 cancel()，避免部分瀏覽器吃掉緊接著的下一句。 */
  function cancelSpeech() {
    clearTimeout(speakTimer);
    if (!synth) return;
    try {
      if (synth.speaking || synth.pending) synth.cancel();
    } catch (_) { /* 略過 */ }
  }

  // 從背景回到前景時，試著恢復音訊（例如接完電話回來）
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && active) resume();
  });

  const api = {
    unlock,
    setActive,
    applyVolume,
    applySession,
    stop,

    /** 每輪結束的提示聲 */
    cue(delay) {
      play(L.cue(S.cue), delay, 'timer');
    },
    /** 最後 3 秒的預告音 */
    tick(delay) {
      play(L.tick, delay, 'timer');
    },
    /** 全部完成的結束音樂 */
    finish(delay) {
      play(L.finish(S.finish), delay, 'timer');
    },
    /** 按下開始的回饋：讓你立刻確認聲音有出來 */
    startSignal() {
      if (S.mode !== 'cue') speak('開始');
      if (S.mode !== 'voice') play(L.start, 0, 'timer');
    },
    /** 手動結束的回饋 */
    endSignal() {
      play(L.end, 0, 'timer');
    },
    /** 設定頁試聽：先停掉上一個試聽，不影響計時中的聲音 */
    preview(kind, id) {
      stop('preview');
      const sound = kind === 'finish' ? L.finish(id) : kind === 'tick' ? L.tick : L.cue(id);
      play(sound, 0, 'preview');
    },
    stopPreview() {
      stop('preview');
    },

    speak,
    cancelSpeech,
    /** 語音狀態：ok 可用｜novoice 找不到中文語音｜none 瀏覽器不支援 */
    speechStatus() {
      if (!synth) return 'none';
      return voicesSeen && !voices.length ? 'novoice' : 'ok';
    },
    /** 可選的中文人聲清單 */
    voiceOptions() {
      return voices.map((v) => ({ uri: v.voiceURI, name: v.name }));
    },
    /** 語音清單載入或變動時的通知（由設定頁指定） */
    onvoices: null,
    /** 目前提示聲的長度（毫秒），語音播報要等這麼久再開始 */
    cueGapMs() {
      return Math.round(L.cue(S.cue).gap * 1000);
    },
    finishMs() {
      return Math.round(L.finish(S.finish).dur * 1000);
    },
  };

  ST.audio = api;

  // 讀取系統的語音清單（有些瀏覽器要等一下才會準備好，所以也監聽 voiceschanged 事件）
  if (synth) {
    loadVoices();
    try {
      synth.addEventListener('voiceschanged', loadVoices);
    } catch (_) {
      synth.onvoiceschanged = loadVoices;
    }
  }
})();
