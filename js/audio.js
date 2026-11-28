/* 音訊引擎：負責「什麼時候、用多大聲」把聲音播出來
 *
 *  - 管理 AudioContext（音訊環境）。瀏覽器規定必須由使用者點擊才能啟用，所以每個按鈕都會先呼叫 unlock()。
 *  - 提示聲音量、iPhone 靜音模式的處理。
 *  - 語音播報：使用瀏覽器內建的 Speech Synthesis（語音合成），聲音來自手機系統。
 *  - 診斷紀錄：把音訊相關的事件記下來，設定頁可以查看，用來排查「為什麼沒聲音」。
 *
 * ★ iPhone 上最重要的觀念：有兩條互相獨立的發聲管道
 *     A. 提示聲與結束音樂 → Web Audio（本檔的 AudioContext）
 *     B. 語音播報         → 系統的語音合成
 *   實測發現：A 正在運作時 B 一開口，A 之後就沒聲音了，而且 A 回報的狀態仍是「運作中」，
 *   所以單純檢查狀態救不回來。
 *   解法是讓兩條管道「輪流」使用輸出：語音開口前先把 A 暫停（suspend），講完再重新啟動（resume）。
 *   重新啟動會讓系統重新接上 A 的輸出。這段流程在程式裡稱為 hold（讓出）。
 */
(function () {
  'use strict';

  const ST = window.SteakTimer;
  const S = ST.store.settings;
  const L = ST.sounds;

  let ctx = null;        // AudioContext，第一次點擊時才建立
  let master = null;     // 總音量節點
  let active = false;    // 計時進行中＝true，這時音訊被中斷要主動恢復
  const playing = new Set();
  // 每呼叫一次 stop() 就加 1。還在「等音訊恢復」的播放要求，發現數字變了就作廢。
  const gens = { timer: 0, preview: 0 };

  // ---------- 診斷紀錄 ----------
  const bootAt = Date.now();
  const logLines = [];

  /** 記下一筆音訊事件（時間為 App 開啟後的「分:秒」） */
  function log(text) {
    const sec = Math.max(0, (Date.now() - bootAt) / 1000);
    logLines.push(`${Math.floor(sec / 60)}:${(sec % 60).toFixed(1).padStart(4, '0')} ${text}`);
    if (logLines.length > 150) logLines.shift();
  }

  /** 音量滑桿 0–100 → 實際增益。用平方曲線，滑桿拉起來比較符合耳朵的感受。 */
  function gainOf(percent) {
    const x = Math.min(100, Math.max(0, percent)) / 100;
    return x * x;
  }

  // ---------- iPhone 的輸出模式（Audio Session） ----------
  // 測試用：網址加上 ?session=playback（或 ambient、auto）可以強制指定輸出模式
  let forcedSession = '';
  try {
    const value = new URLSearchParams(window.location.search).get('session');
    if (['playback', 'ambient', 'auto'].includes(value)) forcedSession = value;
  } catch (_) { /* 取不到網址參數就不強制 */ }

  /** 輸出模式：
   *   playback — 不受手機靜音模式影響；發聲時會中斷其他 App 的音樂。
   *   ambient  — 可以和其他 App 的聲音同時存在，但會遵守手機的靜音模式。 */
  function wantedSession() {
    if (forcedSession) return forcedSession;
    return S.playWhenMuted ? 'playback' : 'ambient';
  }

  let sessionHooked = false;
  function applySession() {
    const session = navigator.audioSession; // iOS 16.4 以上才有
    if (!session) return;
    if (!sessionHooked) {
      sessionHooked = true;
      try {
        session.addEventListener('statechange', () => log(`輸出狀態 → ${session.state}`));
      } catch (_) { /* 沒有這個事件也沒關係 */ }
    }
    const want = wantedSession();
    try {
      if (session.type !== want) {
        session.type = want;
        log(`輸出模式設為 ${want}`);
      }
    } catch (err) {
      log(`輸出模式設定失敗：${err && err.name}`);
    }
  }

  // ---------- 音訊環境的暫停與恢復 ----------
  let resuming = null;    // 進行中的「恢復」要求，避免短時間內重複呼叫
  let resumeAskedAt = 0;
  let suspending = null;  // 進行中的「暫停」要求
  let hold = null;        // 語音播報期間「讓出」輸出：{ until: 最晚什麼時候要拿回來 }

  /** 讓音訊環境（重新）開始運作。回傳 Promise，成功為 true。 */
  function resumeAsync() {
    if (!ctx || ctx.state === 'closed') return Promise.resolve(false);
    if (hold) return Promise.resolve(false);             // 正讓給語音：不恢復（要拿回輸出的人會先結束 hold）
    if (suspending) return suspending.then(resumeAsync); // 暫停還沒完成：等它完成再恢復
    if (ctx.state === 'running') return Promise.resolve(true);
    const now = Date.now();
    if (resuming && now - resumeAskedAt < 1000) return resuming;
    resumeAskedAt = now;
    let request;
    try {
      request = ctx.resume();
    } catch (_) {
      return Promise.resolve(false);
    }
    const mine = (request && request.then
      ? request.then(() => true, () => false)
      : Promise.resolve(ctx.state === 'running')
    ).then((ok) => {
      if (resuming === mine) resuming = null;
      return ok;
    });
    resuming = mine;
    return mine;
  }

  /** 暫停提示聲的管道 */
  function suspendNow() {
    try {
      const request = ctx.suspend();
      const mine = (request && request.then ? request.then(() => {}, () => {}) : Promise.resolve()).then(() => {
        if (suspending === mine) suspending = null;
      });
      suspending = mine;
    } catch (_) { /* 暫停失敗就維持原狀 */ }
  }

  /** 語音開口前：把提示聲的管道暫停，讓出輸出給語音。回傳這一次的讓出紀錄。 */
  function beginHold(text) {
    if (!ctx || ctx.state === 'closed') return null;
    // 粗估這句話要講多久，當作「語音沒有回報講完」時的保險
    const mineHold = { until: Date.now() + Math.min(8000, 900 + String(text).length * 320) };
    const pause = () => {
      if (hold !== mineHold || ctx.state !== 'running') return;
      try {
        const now = ctx.currentTime;
        playing.forEach((item) => item.bus.gain.setTargetAtTime(0, now, 0.012)); // 殘響收掉，免得恢復時冒出尾音
      } catch (_) { /* 略過 */ }
      suspendNow();
    };
    const starting = resuming; // 管道才剛在這次點擊中啟動、還沒跑起來
    hold = mineHold;
    if (ctx.state === 'running') pause();
    else if (starting) starting.then(pause); // 等它真的跑起來再暫停，不干擾 iPhone「點擊當下啟用聲音」的程序
    return mineHold;
  }

  /** 語音講完後：重新啟動提示聲的管道。
   *  只結束「自己那一次」的讓出；如果期間已經換成下一句語音，或提示聲已經先拿回輸出，就不動作。 */
  function endHold(mineHold) {
    if (!hold || hold !== mineHold) return;
    hold = null;
    resumeAsync();
  }

  /** 計時進行中由主程式定期呼叫：提示聲的管道沒有在運作時（被系統中斷、切到背景、語音沒有回報講完）就恢復 */
  function keepAlive() {
    if (!ctx || ctx.state === 'closed') return;
    if (hold) {
      if (Date.now() < hold.until) return; // 語音還在講，先不搶
      hold = null;
      log('語音沒有回報講完，自行恢復音訊');
    }
    if (active && (ctx.state !== 'running' || suspending)) resumeAsync();
  }

  /** 啟用聲音。必須在點擊事件中呼叫。 */
  function unlock() {
    let created = false;
    try {
      applySession();
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) {
          log('這個瀏覽器沒有 Web Audio，無法播放提示聲');
          return false;
        }
        ctx = new AC();
        created = true;
        master = ctx.createGain();
        master.gain.value = gainOf(S.cueVolume);
        master.connect(ctx.destination);
        ctx.addEventListener('statechange', () => {
          log(`音訊狀態 → ${ctx.state}`);
          if (active && ctx.state !== 'running') setTimeout(keepAlive, 60);
        });
        log(`建立音訊（${ctx.state}，${ctx.sampleRate} Hz）`);
      }
      if (!hold) {
        // 已經在運作中：趁這次點擊把輸出「重新接上」（暫停再啟動）。
        // iPhone 有時會出現狀態顯示運作中、實際卻沒聲音的情況，重新啟動可以救回來。
        if (!created && ctx.state === 'running' && !suspending) suspendNow();
        resumeAsync();
      }
      // 播一個聽不見的極短聲音，確保 iPhone 真的打開音訊輸出
      const src = ctx.createBufferSource();
      src.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
      src.connect(ctx.destination);
      src.start(0);
    } catch (err) {
      log(`啟用音訊失敗：${err && err.name}`);
    }
    return !!ctx;
  }

  function setActive(on) {
    active = !!on;
    if (active && !hold) resumeAsync();
  }

  // ---------- 播放 ----------
  function drop(item) {
    clearTimeout(item.timer);
    try {
      item.bus.disconnect();
    } catch (_) { /* 已經拆掉了 */ }
    playing.delete(item);
  }

  /** 把一個音效排進音訊時間軸（呼叫前必須確定音訊正在運作） */
  function schedule(sound, wait, group) {
    const lead = Math.max(0.02, wait);
    const bus = ctx.createGain(); // 每個音效一條獨立線路，之後才能單獨停掉
    bus.connect(master);
    try {
      sound.play(ctx, bus, ctx.currentTime + lead);
    } catch (err) {
      log(`${sound.id} 合成失敗：${err && err.name}`);
    }
    const item = { bus, group, timer: 0 };
    item.timer = setTimeout(() => drop(item), (lead + sound.dur + 0.4) * 1000); // 播完後拆掉線路
    playing.add(item);
  }

  /** 播放一個音效。
   *  delay（秒）    把聲音精準排在未來的某一刻
   *  group          區分「計時用」（timer）與「試聽」（preview）
   *  label          有值時會寫進診斷紀錄
   *  tolerance（秒）音訊需要先恢復時，最多可以晚多久；超過就放棄不播 */
  function play(sound, delay, group, label, tolerance) {
    if (!ctx || !sound) return;
    const g = group || 'timer';
    const wait = Math.max(0, delay || 0);
    if (label) log(`${label}（音訊 ${ctx.state}${hold ? '，語音中' : ''}）`);
    if (ctx.state === 'running' && !hold && !suspending) {
      schedule(sound, wait, g);
      return;
    }
    // 音訊目前沒有在運作（剛建立還沒啟動完成、讓給語音中、或被系統中斷）：先恢復，來得及才播。
    // 來不及就放棄，否則恢復的瞬間會把累積的過期聲音一次全部播出來。
    hold = null; // 有聲音要響：提示聲優先
    const gen = gens[g];
    const asked = Date.now();
    const limit = wait + (tolerance == null ? 0.3 : tolerance);
    resumeAsync().then(() => {
      if (gens[g] !== gen) return; // 等待期間已經被 stop() 取消
      const waited = (Date.now() - asked) / 1000;
      if (ctx.state === 'running' && waited <= limit) schedule(sound, Math.max(0, wait - waited), g);
      else if (label) log(`→ 沒有播出（音訊 ${ctx.state}，等了 ${waited.toFixed(1)} 秒）`);
    });
  }

  /** 停止聲音（含已排定但還沒響的）。不指定 group 就全部停止。 */
  function stop(group) {
    if (group) gens[group] += 1;
    else Object.keys(gens).forEach((key) => { gens[key] += 1; });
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
  const canSpeak = () => !!synth && S.voiceVolume > 0;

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

  /** 播報一段文字。
   *  delayMs 讓語音等提示聲響完再開始；onDone 在這句講完（或失敗）、提示聲的管道恢復後呼叫一次。
   *  iPhone 規定第一次播報必須發生在點擊事件中，所以「開始」與設定頁的試聽都是直接（不延遲）呼叫。 */
  function speak(text, delayMs, onDone) {
    if (!text || !canSpeak()) return;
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
        let finished = false;
        let mineHold = null;
        const done = (how) => {
          if (finished) return;
          finished = true;
          log(`語音${how}`);
          // 稍等一下再拿回輸出：避免切掉語音的尾音，也讓系統有時間收掉語音的輸出
          setTimeout(() => {
            endHold(mineHold);
            if (onDone) onDone();
          }, 200);
        };
        u.onend = () => done('結束');
        u.onerror = (event) => done(`失敗：${(event && event.error) || '不明原因'}`);
        lastUtterance = u; // 留著參照，避免瀏覽器提早回收而中斷播報
        mineHold = beginHold(text);
        log(`語音「${text}」`);
        synth.speak(u);
      } catch (err) {
        log(`語音無法播報：${err && err.name}`);
        hold = null;
        resumeAsync();
      }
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
    if (document.visibilityState === 'visible') keepAlive();
  });

  const api = {
    unlock,
    setActive,
    keepAlive,
    applyVolume,
    applySession,
    stop,

    /** 每輪結束的提示聲 */
    cue(delay) {
      const sound = L.cue(S.cue);
      play(sound, delay, 'timer', `提示聲 ${sound.id}`, 0.6);
    },
    /** 最後 3 秒的預告音（次數多，不寫進診斷紀錄） */
    tick(delay) {
      play(L.tick, delay, 'timer');
    },
    /** 全部完成的結束音樂 */
    finish(delay) {
      const sound = L.finish(S.finish);
      play(sound, delay, 'timer', `結束音樂 ${sound.id}`, 1.5);
    },
    /** 往上的兩聲短音 */
    blip() {
      play(L.start, 0, 'timer', '開始短音', 1.5);
    },
    /** 按下開始的回饋：讓你立刻確認聲音有出來 */
    startSignal() {
      if (S.mode === 'cue' || !canSpeak()) {
        api.blip();
        return;
      }
      // 有語音時：先說「開始」，講完才響短音（兩條管道輪流，不同時出聲）
      const gen = gens.timer;
      speak('開始', 0, () => {
        if (active && gens.timer === gen) api.blip();
      });
    },
    /** 手動結束的回饋 */
    endSignal() {
      play(L.end, 0, 'timer', '結束短音', 1.5);
    },
    /** 設定頁試聽：先停掉上一個試聽，不影響計時中的聲音 */
    preview(kind, id) {
      stop('preview');
      const sound = kind === 'finish' ? L.finish(id) : kind === 'tick' ? L.tick : L.cue(id);
      play(sound, 0, 'preview', `試聽 ${sound.id}`, 1.5);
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

    /** 目前使用（或將會使用）的輸出模式；裝置不支援設定時回傳空字串 */
    sessionType() {
      return navigator.audioSession ? wantedSession() : '';
    },
    /** 讓主程式在診斷紀錄裡加上標記（例如「開始計時」） */
    note: log,
    /** 產生診斷資訊（純文字），顯示在設定頁，可以複製或截圖 */
    diagnostics() {
      const session = navigator.audioSession;
      const standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
        || navigator.standalone === true;
      return [
        `音訊：${ctx ? `${ctx.state}，${ctx.sampleRate} Hz` : '尚未啟用（請先按一次測試或開始）'}`,
        `輸出模式：${session ? `${session.type}／${session.state || '狀態不明'}` : '這個瀏覽器不支援設定'}${forcedSession ? '（網址強制指定）' : ''}`,
        `語音：${api.speechStatus()}，中文語音 ${voices.length} 個，音量 ${S.voiceVolume}%`,
        `設定：${S.mode}／${S.cue}／${S.finish}／提示聲音量 ${S.cueVolume}%／靜音仍發聲 ${S.playWhenMuted ? '開' : '關'}／預告音 ${S.prewarn ? '開' : '關'}`,
        `開啟方式：${standalone ? '主畫面 App' : '瀏覽器分頁'}`,
        navigator.userAgent,
        '── 紀錄（最新的在最下面）──',
      ].concat(logLines.slice(-45)).join('\n');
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
