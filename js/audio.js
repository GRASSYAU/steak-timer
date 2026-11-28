/* 音訊引擎：負責「什麼時候、用多大聲」把聲音播出來
 *
 * 所有聲音都走同一條管道（Web Audio 的 AudioContext）：
 *   - 提示聲、預告音、結束音樂：即時合成（見 sounds.js）
 *   - 語音：預先合成好的音檔（voice/*.mp3，一個檔案裝全部句子，播放時只取其中一段）
 *
 * 為什麼語音不用手機內建的「語音合成」？
 *   在 iPhone 上，系統語音和 Web Audio 是兩條獨立的管道，會互相搶輸出：
 *   系統語音一開口，Web Audio 就沒聲音；改成輪流暫停／重新啟動又會造成延遲。
 *   全部走同一條管道就沒有這個問題，而且語音可以精準排在提示聲之後。
 *
 * 另外提供診斷紀錄：把音訊相關的事件與量測記下來，設定頁可以查看，用來排查沒聲音或延遲。
 */
(function () {
  'use strict';

  const ST = window.SteakTimer;
  const S = ST.store.settings;
  const L = ST.sounds;
  const PACKS = ST.voicePacks || {}; // 語音包清單，由 voicemap.js 提供

  let ctx = null;        // AudioContext，第一次點擊時才建立
  let cueGain = null;    // 提示聲、預告音、結束音樂的音量
  let voiceGain = null;  // 語音的音量
  let active = false;    // 計時進行中＝true，這時音訊被系統中斷要主動恢復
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
    if (logLines.length > 200) logLines.shift();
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

  // ---------- 音訊環境 ----------
  let resuming = null;   // 進行中的「恢復」要求，避免短時間內重複呼叫
  let resumeAskedAt = 0;

  /** 讓音訊環境（重新）開始運作。回傳 Promise，成功為 true。 */
  function resumeAsync() {
    if (!ctx || ctx.state === 'closed') return Promise.resolve(false);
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

  /** 計時進行中由主程式定期呼叫：音訊若被系統中斷（來電、切到背景）就嘗試恢復 */
  function keepAlive() {
    if (active && ctx && ctx.state !== 'running' && ctx.state !== 'closed') resumeAsync();
  }

  /** 啟用聲音。必須在點擊事件中呼叫。 */
  function unlock() {
    try {
      applySession();
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) {
          log('這個瀏覽器沒有 Web Audio，無法發出聲音');
          return false;
        }
        ctx = new AC();
        cueGain = ctx.createGain();
        cueGain.gain.value = gainOf(S.cueVolume);
        cueGain.connect(ctx.destination);
        voiceGain = ctx.createGain();
        voiceGain.gain.value = gainOf(S.voiceVolume);
        voiceGain.connect(ctx.destination);
        ctx.addEventListener('statechange', () => {
          log(`音訊狀態 → ${ctx.state}`);
          clockMark = null; // 暫停期間音訊時鐘不走，之前的比對基準作廢
          if (active && ctx.state !== 'running') setTimeout(keepAlive, 60);
        });
        log(`建立音訊（${ctx.state}，${ctx.sampleRate} Hz）`);
        retryDecode();
      }
      resumeAsync();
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
    if (active) resumeAsync();
  }

  // ---------- 量測：用來找出「聲音比畫面慢」發生在哪一段 ----------
  let clockMark = null; // 上次比對時的 { 真實時鐘, 音訊時鐘 }

  /** 回傳一段文字：音訊狀態、音訊時鐘相對真實時鐘的誤差、系統回報的輸出延遲 */
  function clockReport() {
    if (!ctx) return '音訊尚未啟用';
    const parts = [`音訊 ${ctx.state}`];
    try {
      const wall = performance.now();
      const audioTime = ctx.currentTime;
      if (clockMark && ctx.state === 'running') {
        // 兩個時鐘在同一段時間內各走了多久；負值＝音訊時鐘落後（聲音會比預期晚出來）
        const drift = (audioTime - clockMark.audioTime) * 1000 - (wall - clockMark.wall);
        parts.push(`音訊時鐘誤差 ${Math.round(drift)} ms`);
      }
      clockMark = ctx.state === 'running' ? { wall, audioTime } : null;
      const latency = [];
      if (typeof ctx.baseLatency === 'number') latency.push(`基本 ${Math.round(ctx.baseLatency * 1000)}`);
      if (typeof ctx.outputLatency === 'number') latency.push(`回報 ${Math.round(ctx.outputLatency * 1000)}`);
      if (typeof ctx.getOutputTimestamp === 'function') {
        const stamp = ctx.getOutputTimestamp();
        if (stamp && stamp.performanceTime > 0) {
          // 「已經算好的聲音」與「實際正在從喇叭出來的聲音」相差多久
          const measured = (audioTime - stamp.contextTime) * 1000 - (wall - stamp.performanceTime);
          latency.push(`實測 ${Math.round(measured)}`);
        }
      }
      if (latency.length) parts.push(`輸出延遲 ${latency.join('／')} ms`);
    } catch (_) { /* 量不到就略過 */ }
    return parts.join('，');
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
    bus.connect(sound.voice ? voiceGain : cueGain);
    try {
      sound.play(ctx, bus, ctx.currentTime + lead);
    } catch (err) {
      log(`${sound.id} 播放失敗：${err && err.name}`);
    }
    const item = { bus, group, timer: 0 };
    item.timer = setTimeout(() => drop(item), (lead + sound.dur + 0.4) * 1000); // 播完後拆掉線路
    playing.add(item);
  }

  /** 播放一個音效。
   *  delay（秒）    把聲音精準排在未來的某一刻
   *  group          區分「計時用」（timer）與「試聽」（preview）
   *  tolerance（秒）音訊需要先恢復時，最多可以晚多久；超過就放棄不播 */
  function play(sound, delay, group, tolerance) {
    if (!ctx || !sound) return;
    const g = group || 'timer';
    const wait = Math.max(0, delay || 0);
    if (ctx.state === 'running') {
      schedule(sound, wait, g);
      return;
    }
    // 音訊目前沒有在運作（剛建立還沒啟動完成，或被系統中斷）：先恢復，來得及才播。
    // 來不及就放棄，否則恢復的瞬間會把累積的過期聲音一次全部播出來。
    const gen = gens[g];
    const asked = Date.now();
    const before = ctx.state;
    const limit = wait + (tolerance == null ? 0.3 : tolerance);
    resumeAsync().then(() => {
      if (gens[g] !== gen) return; // 等待期間已經被 stop() 取消
      const waited = (Date.now() - asked) / 1000;
      if (ctx.state === 'running' && waited <= limit) schedule(sound, Math.max(0, wait - waited), g);
      else if (sound !== L.tick) log(`${sound.id} 沒有播出（音訊 ${before}→${ctx.state}，等了 ${waited.toFixed(1)} 秒）`);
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
    if (!ctx) return;
    [[cueGain, S.cueVolume], [voiceGain, S.voiceVolume]].forEach(([node, percent]) => {
      try {
        node.gain.setTargetAtTime(gainOf(percent), ctx.currentTime, 0.02);
      } catch (_) {
        node.gain.value = gainOf(percent);
      }
    });
  }

  // ---------- 語音包 ----------
  // 一個語音包＝一個 mp3（所有句子接在一起）＋每一句在檔案裡的位置。載入後解碼成 AudioBuffer 留在記憶體。
  const voice = { id: '', status: 'none', buffer: null, bytes: null, error: '' };
  const SEG_BEFORE = 0.05; // 每一句前後多取一點，容許不同瀏覽器解碼 mp3 時的些微位移
  const SEG_AFTER = 0.07;

  const packOf = (id) => PACKS[id] || PACKS[Object.keys(PACKS)[0]] || null;

  /** 把 mp3 解碼成 AudioBuffer。優先用「離線」的音訊環境，這樣還沒按任何按鈕也能先解碼。 */
  function decode(bytes) {
    let target = null;
    const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (Offline) {
      for (const rate of [22050, 44100]) { // 語音用 22 kHz 就夠，省記憶體；舊瀏覽器不支援時退回 44.1 kHz
        try {
          target = new Offline(1, 1, rate);
          break;
        } catch (_) { /* 試下一個取樣率 */ }
      }
    }
    target = target || ctx;
    if (!target) return Promise.reject(new Error('no-context'));
    return new Promise((resolve, reject) => {
      // 舊版 Safari 只支援回呼寫法，新版會回傳 Promise；兩種都接
      const maybe = target.decodeAudioData(bytes, resolve, reject);
      if (maybe && maybe.catch) maybe.catch(reject);
    });
  }

  function finishDecode(id, bytes) {
    return decode(bytes).then((buffer) => {
      if (voice.id !== id) return;
      voice.buffer = buffer;
      voice.bytes = null;
      voice.status = 'ready';
      log(`語音包 ${id} 就緒（${Math.round(buffer.duration)} 秒，${buffer.sampleRate} Hz）`);
      if (typeof api.onvoice === 'function') api.onvoice();
    });
  }

  /** 載入語音包（不需要使用者點擊，App 一打開就可以先做） */
  function loadVoice(id) {
    const pack = packOf(id);
    if (!pack) {
      voice.status = 'none';
      return;
    }
    const key = Object.keys(PACKS).find((k) => PACKS[k] === pack);
    if (voice.id === key && (voice.status === 'ready' || voice.status === 'loading')) return;
    Object.assign(voice, { id: key, status: 'loading', buffer: null, bytes: null, error: '' });
    if (typeof api.onvoice === 'function') api.onvoice();
    fetch(pack.file)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.arrayBuffer();
      })
      .then((bytes) => {
        if (voice.id !== key) return undefined;
        voice.bytes = bytes.slice(0); // 留一份：萬一現在還不能解碼，等音訊啟用後再試
        return finishDecode(key, bytes);
      })
      .catch((err) => {
        if (voice.id !== key) return;
        if (err && err.message === 'no-context' && voice.bytes) {
          voice.status = 'waiting'; // 等使用者第一次點擊、音訊啟用後再解碼
          return;
        }
        voice.status = 'error';
        voice.error = (err && (err.message || err.name)) || '不明原因';
        log(`語音包 ${key} 載入失敗：${voice.error}`);
        if (typeof api.onvoice === 'function') api.onvoice();
      });
  }

  /** 音訊啟用後，補做之前做不了的解碼 */
  function retryDecode() {
    if (voice.status !== 'waiting' || !voice.bytes) return;
    const id = voice.id;
    voice.status = 'loading';
    finishDecode(id, voice.bytes).catch((err) => {
      if (voice.id !== id) return;
      voice.status = 'error';
      voice.error = (err && (err.message || err.name)) || '解碼失敗';
      log(`語音包 ${id} 解碼失敗：${voice.error}`);
    });
  }

  /** 把語音包裡的一句話包成跟 sounds.js 一樣的「音效物件」 */
  function voiceSound(segId) {
    const pack = packOf(voice.id);
    const seg = pack && pack.segs[segId];
    if (!seg || voice.status !== 'ready' || !voice.buffer) return null;
    const offset = Math.max(0, seg[0] - SEG_BEFORE);
    const length = Math.min(voice.buffer.duration - offset, seg[1] + SEG_BEFORE + SEG_AFTER);
    return {
      id: `語音 ${segId}`,
      voice: true,
      dur: length,
      play(context, dest, t) {
        const src = context.createBufferSource();
        src.buffer = voice.buffer;
        src.connect(dest);
        src.start(t, offset, length);
      },
    };
  }

  let voiceMissLogged = '';
  /** 播一句語音。delay（秒）同樣可以精準排在未來。回傳這句話的長度（秒），播不了回傳 0。 */
  function say(segId, delay, group) {
    const sound = voiceSound(segId);
    if (!sound) {
      const why = `${voice.id || '無'}／${voice.status}／${segId}`;
      if (voiceMissLogged !== why) { // 同樣的原因只記一次，免得洗版
        voiceMissLogged = why;
        log(`語音沒有播出（語音包 ${voice.id || '未設定'}：${voice.status}，句子 ${segId}）`);
      }
      return 0;
    }
    play(sound, delay, group || 'timer', 1.0);
    return sound.dur;
  }

  // 從背景回到前景時，試著恢復音訊（例如接完電話回來）
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') keepAlive();
  });

  const pad3 = (n) => String(n).padStart(3, '0');

  const api = {
    unlock,
    setActive,
    keepAlive,
    applyVolume,
    applySession,
    stop,
    clockReport,

    /** 每輪結束的提示聲 */
    cue(delay) {
      play(L.cue(S.cue), delay, 'timer', 0.6);
    },
    /** 最後 3 秒的預告音 */
    tick(delay) {
      play(L.tick, delay, 'timer');
    },
    /** 全部完成的結束音樂 */
    finish(delay) {
      play(L.finish(S.finish), delay, 'timer', 1.5);
    },
    /** 手動結束的回饋：往下兩聲短音 */
    endSignal() {
      play(L.end, 0, 'timer', 1.5);
    },
    /** 按下開始的回饋：往上兩聲短音，接著語音「開始」（有開語音的話）。讓你立刻確認聲音有出來。 */
    startSignal() {
      play(L.start, 0, 'timer', 1.5);
      if (S.mode !== 'cue') api.say('start', L.start.dur + 0.1);
    },
    /** 翻面的語音：「翻面，第 n 次」；快結束時改報「還剩兩輪」「最後一輪」。left＝還剩幾輪。 */
    flipVoice(n, left, delay) {
      let seg = n >= 1 && n <= 99 ? `n${pad3(n)}` : 'flip'; // 超過 99 次只說「翻面」
      if (left === 1) seg = 'last';
      else if (left === 2) seg = 'left2';
      return api.say(seg, delay);
    },
    /** 「計時完成」 */
    doneVoice(delay) {
      return api.say('done', delay);
    },
    /** 設定頁試聽：先停掉上一個試聽，不影響計時中的聲音 */
    preview(kind, id) {
      stop('preview');
      if (kind === 'voice') {
        api.say('n001', 0, 'preview');
        return;
      }
      const sound = kind === 'finish' ? L.finish(id) : kind === 'tick' ? L.tick : L.cue(id);
      log(`試聽 ${sound.id}（音訊 ${ctx ? ctx.state : '未啟用'}）`);
      play(sound, 0, 'preview', 1.5);
    },
    stopPreview() {
      stop('preview');
    },

    /** 播語音包裡的一句（句子代號見 voicemap.js） */
    say,
    loadVoice,
    /** 語音包清單（設定頁用）：[{ id, name }] */
    voiceList() {
      return Object.keys(PACKS).map((id) => ({ id, name: PACKS[id].name }));
    },
    /** 目前語音包的狀態：none 沒有語音包｜loading 載入中｜waiting 等音訊啟用｜ready 可用｜error 失敗 */
    voiceStatus() {
      return voice.status;
    },
    /** 語音包狀態改變時的通知（由設定頁指定） */
    onvoice: null,
    /** 目前提示聲的長度（秒），語音要排在這之後 */
    cueGap() {
      return L.cue(S.cue).gap;
    },
    finishDur() {
      return L.finish(S.finish).dur;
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
        `語音包：${voice.id || '無'}／${voice.status}${voice.error ? `（${voice.error}）` : ''}，音量 ${S.voiceVolume}%`,
        `設定：${S.mode}／${S.cue}／${S.finish}／提示聲音量 ${S.cueVolume}%／靜音仍發聲 ${S.playWhenMuted ? '開' : '關'}／預告音 ${S.prewarn ? '開' : '關'}`,
        `開啟方式：${standalone ? '主畫面 App' : '瀏覽器分頁'}`,
        navigator.userAgent,
        '── 紀錄（最新的在最下面）──',
      ].concat(logLines.slice(-60)).join('\n');
    },
  };

  ST.audio = api;
})();
