/* 主程式：計時狀態機、畫面更新、設定頁與料理紀錄
 *
 * 計時的核心觀念：
 *   1. 不是「每秒減 1」，而是記下「這一輪幾點結束」（roundEndAt），隨時用「結束時間 − 現在」算剩餘。
 *      這樣不會累積誤差；手機暫時被切到背景，回來後也會自動對上真實時間。
 *   2. 聲音不是「時間到才播」，而是在到點前一點點，預先排進音訊時間軸（scheduleSounds）。
 *      音訊時間軸非常精準，所以「嗶、嗶、嗶、翻面」的節奏不會忽快忽慢。
 */
(function () {
  'use strict';

  const ST = window.SteakTimer;
  const store = ST.store;
  const audio = ST.audio;
  const sounds = ST.sounds;
  const S = store.settings;
  const LIM = store.LIMITS;
  const SVGNS = 'http://www.w3.org/2000/svg';

  const TICK_MS = 50;                        // 多久檢查一次時間
  const LOOKAHEAD_MS = 150;                  // 提前多久把聲音排進音訊時間軸
  const LATE_LIMIT_MS = 1500;                // 晚超過這麼久就不補響提示（例如螢幕鎖定後才回來）
  const INFINITE_LIMIT_MS = 60 * 60 * 1000;  // 無限循環的安全上限：一小時後自動結束，避免忘記關
  const PAUSE_WAKE_MS = 10 * 60 * 1000;      // 暫停超過十分鐘就不再強制螢幕常亮
  const SAMPLE_TEXT = '翻面，第 1 次';
  // iPhone／iPad（新款 iPad 會自稱是 Mac，所以多看一個「是否支援多點觸控」）
  const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const RING_R = 116;
  const RING_C = 2 * Math.PI * RING_R;

  // ---------- 小工具 ----------
  const $ = (id) => document.getElementById(id);
  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
  const pad = (n) => String(n).padStart(2, '0');

  /** 秒數 → 「分:秒」 */
  function fmt(sec) {
    const s = Math.max(0, Math.round(sec));
    return `${Math.floor(s / 60)}:${pad(s % 60)}`;
  }

  function fmtDate(iso) {
    const d = new Date(iso);
    return `${d.getMonth() + 1}/${d.getDate()}（${'日一二三四五六'[d.getDay()]}）${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /** 建立 HTML 元素。文字一律用 textContent 放進去，使用者輸入的內容不會被當成 HTML 執行。 */
  function h(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([key, value]) => {
      if (value == null || value === false) return;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    });
    kids.flat().forEach((kid) => {
      if (kid != null) node.append(kid);
    });
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS(SVGNS, 'svg');
    const use = document.createElementNS(SVGNS, 'use');
    svg.setAttribute('class', 'ic');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  /** 重新播放一段 CSS 動畫 */
  function replay(node, cls) {
    node.classList.remove(cls);
    void node.offsetWidth;
    node.classList.add(cls);
  }

  // 抓取畫面上會用到的元素
  const el = {};
  ['app', 'flash', 'dial', 'segments', 'ringProg', 'ringTip', 'num', 'sub', 'note', 'wakeBadge',
    'statElapsed', 'statDone', 'statLeft',
    'intMinus', 'intPlus', 'intVal', 'infBtn', 'rndStepper', 'rndMinus', 'rndPlus', 'rndVal', 'totalHint',
    'startBtn', 'pauseBtn', 'resumeBtn', 'againBtn', 'minusRound', 'plusRound',
    'endBtn', 'endPausedBtn', 'discardBtn', 'logBtn', 'backBtn', 'historyBtn', 'settingsBtn', 'toast',
    'settingsSheet', 'modeSeg', 'modeHint', 'cueList', 'finishList', 'cueVol', 'cueVolVal', 'voiceVol', 'voiceVolVal',
    'voiceRow', 'voiceSel', 'voiceTest', 'voiceHint', 'swPrewarn', 'swMuted', 'mutedRow', 'swAutoLog', 'about',
    'muteHint', 'cueTest', 'diag', 'diagText', 'diagCopy',
    'historySheet', 'histCount', 'bestCard', 'bestList', 'histList', 'histEmpty', 'csvBtn', 'backupBtn', 'restoreBtn', 'restoreFile',
    'editorSheet', 'edSummary', 'edCuts', 'edCutCustom', 'edThick', 'edThickMinus', 'edThickPlus', 'edDoneness', 'edStars', 'edNote',
    'edSave', 'edApply', 'edDelete',
    'confirmSheet', 'cfTitle', 'cfMsg', 'cfOk', 'cfCancel',
  ].forEach((id) => {
    el[id] = $(id);
  });

  let toastTimer = 0;
  function toast(message, ms) {
    el.toast.textContent = message;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), ms || 2800);
  }

  // ======================================================================
  //  計時狀態
  // ======================================================================
  const T = {
    mode: 'idle',        // idle 待機｜running 計時中｜paused 暫停｜done 完成
    interval: 0,         // 每輪毫秒數（計時開始後固定）
    total: 0,            // 總輪數；Infinity＝無限循環
    round: 1,            // 目前第幾輪
    roundEndAt: 0,       // 本輪結束的時間點（Date.now() 的時間）
    remainMs: 0,         // 暫停時保留的剩餘毫秒
    startedAt: 0,
    pausedAt: 0,
    pausedMs: 0,         // 累計暫停了多久
    sched: { boundary: false, ticks: 0 }, // 本輪已經預排了哪些聲音
    result: null,        // 完成後的摘要
  };

  let tickTimer = 0;
  let rafId = 0;
  let pauseWakeTimer = 0;
  let segEls = [];
  const shown = { whole: null, hot: null, elapsed: null, done: null, left: null }; // 畫面上目前顯示的值，有變才更新

  const cueOn = () => S.mode !== 'voice';
  const voiceOn = () => S.mode !== 'cue';
  const isInfinite = () => !Number.isFinite(T.total);

  function resetSched() {
    T.sched.boundary = false;
    T.sched.ticks = 0;
  }

  /** 把設定套到待機畫面 */
  function loadIdle() {
    T.interval = S.interval * 1000;
    T.total = S.infinite ? Infinity : S.rounds;
    T.round = 1;
    T.result = null;
    buildSegments();
  }

  // ---------- 螢幕常亮（Wake Lock API） ----------
  const wake = {
    lock: null,
    wanted: false,
    warned: false,
    async on() {
      this.wanted = true;
      if (!('wakeLock' in navigator)) return this.fail();
      if (this.lock || document.visibilityState !== 'visible') return undefined;
      try {
        const lock = await navigator.wakeLock.request('screen');
        if (!this.wanted) { // 等待期間計時已經結束
          lock.release().catch(() => {});
          return undefined;
        }
        this.lock = lock;
        lock.addEventListener('release', () => {
          if (this.lock === lock) this.lock = null;
          this.paint();
        });
      } catch (_) {
        this.fail();
      }
      return this.paint();
    },
    off() {
      this.wanted = false;
      if (this.lock) {
        this.lock.release().catch(() => {});
        this.lock = null;
      }
      this.paint();
    },
    fail() {
      const touch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
      if (!this.warned && touch) {
        this.warned = true;
        toast('無法讓螢幕保持常亮，請留意別讓螢幕熄滅', 4000);
      }
      this.paint();
    },
    paint() {
      el.wakeBadge.hidden = !this.lock;
    },
  };

  // ======================================================================
  //  計時流程
  // ======================================================================
  function setMode(mode) {
    T.mode = mode;
    el.app.dataset.mode = mode;
    el.app.dataset.infinite = String(isInfinite());
    clearInterval(tickTimer);
    clearTimeout(pauseWakeTimer);
    tickTimer = 0;

    if (mode === 'running') {
      tickTimer = setInterval(tick, TICK_MS);
      audio.setActive(true);
      wake.on();
      kickFrame();
    } else if (mode === 'paused') {
      audio.setActive(false);
      pauseWakeTimer = setTimeout(() => wake.off(), PAUSE_WAKE_MS);
    } else {
      audio.setActive(false);
      wake.off();
    }
    paintSegments();
    paint(true);
  }

  function start() {
    if (T.mode === 'running') return;
    audio.unlock(); // 一定要在點擊事件中呼叫，瀏覽器才允許發聲
    audio.stop();
    audio.cancelSpeech();
    loadIdle();
    T.startedAt = Date.now();
    T.pausedMs = 0;
    T.roundEndAt = T.startedAt + T.interval;
    resetSched();
    audio.note(`開始計時：每 ${S.interval} 秒 × ${S.infinite ? '無限' : S.rounds + ' 輪'}，提示方式 ${S.mode}`);
    setMode('running');
    audio.startSignal();
  }

  function pause() {
    if (T.mode !== 'running') return;
    const now = Date.now();
    T.remainMs = clamp(T.roundEndAt - now, 0, T.interval);
    T.pausedAt = now;
    audio.stop(); // 連同已經預排、還沒響的聲音一起取消
    audio.cancelSpeech();
    resetSched();
    audio.note('暫停');
    setMode('paused');
  }

  function resume() {
    if (T.mode !== 'paused') return;
    audio.unlock();
    const now = Date.now();
    T.pausedMs += now - T.pausedAt;
    T.roundEndAt = now + T.remainMs;
    resetSched();
    audio.note('繼續');
    setMode('running');
  }

  /** 計時中調整總輪數（只影響這一次，不會改掉設定） */
  function adjustRounds(delta) {
    if (T.mode !== 'running' || isInfinite()) return;
    const next = clamp(T.total + delta, T.round, LIM.roundsMax);
    if (next === T.total) {
      toast(delta < 0 ? '這已經是最後一輪了' : `最多 ${LIM.roundsMax} 輪`);
      return;
    }
    const wasLast = T.round >= T.total;
    T.total = next;
    // 如果已經替本輪排好聲音，而「是不是最後一輪」變了，就取消重排（提示聲 ↔ 結束音樂）
    if (T.sched.boundary && wasLast !== (T.round >= T.total)) {
      audio.stop();
      T.sched.boundary = false;
    }
    buildSegments();
    paint(true);
    replay(el.sub, 'pop');
  }

  /** 每 50 毫秒執行一次：檢查是否跨過一輪的邊界，並預排接下來的聲音 */
  function tick() {
    if (T.mode !== 'running') return;
    audio.keepAlive(); // 提示聲的管道若被系統中斷（例如語音播報、來電），在這裡自動恢復
    const now = Date.now();
    let crossed = 0;
    let hadCue = false;

    while (now >= T.roundEndAt) {
      if (T.round >= T.total) {
        finish('auto');
        return;
      }
      // 預排的聲音只屬於「第一個」跨過的邊界；每跨過一輪就把預排紀錄清掉
      if (crossed === 0) hadCue = T.sched.boundary;
      resetSched();
      T.round += 1;
      T.roundEndAt += T.interval;
      crossed += 1;
    }

    if (crossed > 0) {
      const late = now - (T.roundEndAt - T.interval); // 距離剛跨過的邊界多久了
      if (crossed === 1 && late < LATE_LIMIT_MS) {
        if (cueOn() && !hadCue) audio.cue(0); // 來不及預排（例如剛從背景回來）就立刻補響
        announceFlip(T.round - 1);
      } else {
        audio.stop(); // 清掉離開前已排定、現在已經過期的聲音
        toast(`計時在背景持續進行，已略過 ${crossed} 次提示`, 3600);
      }
      paintSegments();
      paint(true);
    }

    if (isInfinite() && (T.round - 1) * T.interval >= INFINITE_LIMIT_MS) {
      finish('limit');
      return;
    }
    scheduleSounds(T.roundEndAt - now);
  }

  /** 在到點前，把聲音排進音訊時間軸的精確位置 */
  function scheduleSounds(remain) {
    if (!T.sched.boundary && remain <= LOOKAHEAD_MS) {
      T.sched.boundary = true;
      const delay = Math.max(0, remain) / 1000;
      if (T.round >= T.total) audio.finish(delay);
      else if (cueOn()) audio.cue(delay);
    }
    if (!S.prewarn) return;
    for (let k = 3; k >= 1; k--) {
      const bit = 1 << k;
      if (T.sched.ticks & bit) continue;
      const until = remain - k * 1000; // 距離「剩 k 秒」那一刻還有多久
      if (until > LOOKAHEAD_MS) continue;
      T.sched.ticks |= bit;
      if (until > -80) audio.tick(Math.max(0, until) / 1000); // 已經過頭的就不補響
    }
  }

  /** 一輪結束：閃畫面、語音播報 */
  function announceFlip(flipNo) {
    replay(el.flash, 'go');
    replay(el.dial, 'flip');
    if (navigator.vibrate) {
      try {
        navigator.vibrate([180, 80, 180]); // iPhone 不支援，Android 才會震動
      } catch (_) { /* 略過 */ }
    }
    if (!voiceOn()) return;
    const left = T.total - flipNo; // 還剩幾輪（無限循環時為 Infinity）
    let text = `翻面，第 ${flipNo} 次`;
    if (left === 1) text = '翻面，最後一輪';
    else if (left === 2) text = '翻面，還剩兩輪';
    audio.speak(text, cueOn() ? audio.cueGapMs() : 0);
  }

  /** 結束計時。by：auto 全部輪數完成｜manual 手動結束｜limit 無限循環達到上限 */
  function finish(by) {
    if (T.mode !== 'running' && T.mode !== 'paused') return;
    if (openSheets.includes(el.confirmSheet)) closeSheet(el.confirmSheet);
    const now = Date.now();
    const auto = by === 'auto';
    const remain = T.mode === 'paused' ? T.remainMs : clamp(T.roundEndAt - now, 0, T.interval);
    const roundsDone = auto ? T.total : T.round - 1;
    const activeMs = auto ? T.total * T.interval : (T.round - 1) * T.interval + (T.interval - remain);
    const pausedMs = T.pausedMs + (T.mode === 'paused' ? now - T.pausedAt : 0);
    audio.note(auto ? `計時完成，共 ${roundsDone} 輪` : `手動結束，完成 ${roundsDone} 輪`);

    if (auto) {
      if (!T.sched.boundary) {
        // 正常情況下結束音樂已經預排好了；會走到這裡代表是從背景回來才發現時間已到
        audio.stop();
        audio.finish(0);
      }
      if (voiceOn()) audio.speak('計時完成', audio.finishMs() + 150);
      replay(el.flash, 'ok');
    } else {
      audio.stop();
      audio.cancelSpeech();
      audio.endSignal();
      if (by === 'limit') toast('無限循環已滿一小時，自動結束', 5000);
    }

    const data = {
      startedAt: new Date(T.startedAt).toISOString(),
      intervalSec: T.interval / 1000,
      roundsPlanned: isInfinite() ? null : T.total,
      roundsDone,
      activeSec: Math.round(activeMs / 1000),
      pausedSec: Math.round(pausedMs / 1000),
      endedBy: auto ? 'auto' : 'manual',
    };
    T.result = { rounds: roundsDone, activeMs, by, data, recordId: null };
    // 至少完成一輪才自動記錄，避免按錯馬上取消也留下一筆
    if (S.autoLog && roundsDone >= 1) {
      const rec = store.records.add(data);
      if (rec) T.result.recordId = rec.id;
    }
    resetSched();
    setMode('done');
  }

  /** 回到待機（不留紀錄） */
  function backToIdle() {
    audio.stop();
    audio.cancelSpeech();
    loadIdle();
    setMode('idle');
  }

  // ======================================================================
  //  畫面
  // ======================================================================
  function arcPath(r, a0, a1) {
    const rad = Math.PI / 180;
    const x0 = 150 + r * Math.cos(a0 * rad);
    const y0 = 150 + r * Math.sin(a0 * rad);
    const x1 = 150 + r * Math.cos(a1 * rad);
    const y1 = 150 + r * Math.sin(a1 * rad);
    return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  }

  /** 畫外圈：總共幾輪就切成幾格（無限循環不畫） */
  function buildSegments() {
    el.segments.textContent = '';
    segEls = [];
    if (isInfinite()) return;
    const n = T.total;
    const step = 360 / n;
    const gap = n === 1 ? 0 : Math.min(2.6, step * 0.3);
    for (let i = 0; i < n; i++) {
      const a0 = -90 + i * step + gap / 2;
      const a1 = Math.min(-90 + (i + 1) * step - gap / 2, a0 + 359.9);
      const path = document.createElementNS(SVGNS, 'path');
      path.setAttribute('d', arcPath(141, a0, a1));
      path.setAttribute('class', 'seg');
      el.segments.append(path);
      segEls.push(path);
    }
    paintSegments();
  }

  function paintSegments() {
    const doneCount = T.mode === 'done' && T.result ? T.result.rounds : T.mode === 'idle' ? 0 : T.round - 1;
    const active = T.mode === 'running' || T.mode === 'paused';
    segEls.forEach((seg, i) => {
      seg.setAttribute('class', 'seg' + (i < doneCount ? ' done' : active && i === T.round - 1 ? ' current' : ''));
    });
  }

  function setRing(frac) {
    const f = clamp(frac, 0, 1);
    el.ringProg.style.strokeDashoffset = (RING_C * (1 - f)).toFixed(1);
    el.ringProg.style.opacity = f > 0.003 ? 1 : 0;
    const angle = (f * 360 - 90) * Math.PI / 180;
    el.ringTip.setAttribute('cx', (150 + RING_R * Math.cos(angle)).toFixed(1));
    el.ringTip.setAttribute('cy', (150 + RING_R * Math.sin(angle)).toFixed(1));
    el.ringTip.style.opacity = f > 0.003 && f < 0.997 ? 1 : 0;
  }

  function subText() {
    const roundText = isInfinite() ? `第 ${T.round} 輪` : `第 ${T.round} / ${T.total} 輪`;
    if (T.mode === 'running') return roundText;
    if (T.mode === 'paused') return `已暫停 · ${roundText}`;
    if (T.mode === 'done' && T.result) return `共 ${T.result.rounds} 輪 · ${fmt(T.result.activeMs / 1000)}`;
    return '準備開始';
  }

  function noteText() {
    if (T.mode === 'idle') return isInfinite() ? '無限循環，煎好後按「結束」' : '';
    if (T.mode !== 'done' || !T.result) return '';
    if (T.result.recordId) return '已記錄，評分可以之後再補';
    return S.autoLog && T.result.rounds < 1 ? '未滿一輪，沒有自動記錄' : '';
  }

  /** 更新整個畫面。force＝true 時不管有沒有變化都重畫。 */
  function paint(force) {
    const now = Date.now();
    let remain = T.interval;
    if (T.mode === 'running') remain = clamp(T.roundEndAt - now, 0, T.interval);
    else if (T.mode === 'paused') remain = T.remainMs;
    else if (T.mode === 'done') remain = 0;

    setRing(T.mode === 'idle' ? 0 : 1 - remain / T.interval);

    const counting = T.mode === 'running' || T.mode === 'paused';
    const whole = counting ? Math.max(1, Math.ceil(remain / 1000)) : Math.round(T.interval / 1000);
    const hot = counting && whole <= 3;
    if (force || whole !== shown.whole) {
      el.num.textContent = whole;
      if (!force && hot && T.mode === 'running') replay(el.num, 'pop');
      shown.whole = whole;
    }
    if (force || hot !== shown.hot) {
      el.dial.classList.toggle('is-hot', hot);
      shown.hot = hot;
    }

    // 下方資訊列：已過時間無條件捨去、剩餘時間無條件進位，兩者相加剛好等於總時間
    let elapsedMs = (T.round - 1) * T.interval + (T.interval - remain);
    let doneRounds = T.round - 1;
    if (T.mode === 'done' && T.result) {
      elapsedMs = T.result.activeMs;
      doneRounds = T.result.rounds;
    } else if (T.mode === 'idle') {
      elapsedMs = 0;
      doneRounds = 0;
    }
    const elapsed = Math.floor(elapsedMs / 1000);
    const left = isInfinite() ? '∞' : fmt(Math.ceil(Math.max(0, T.total * T.interval - elapsedMs) / 1000));
    if (force || elapsed !== shown.elapsed) {
      el.statElapsed.textContent = fmt(elapsed);
      shown.elapsed = elapsed;
    }
    if (force || left !== shown.left) {
      el.statLeft.textContent = left;
      shown.left = left;
    }
    if (force || doneRounds !== shown.done) {
      el.statDone.textContent = `${doneRounds} 輪`;
      shown.done = doneRounds;
    }

    if (force) {
      el.sub.textContent = subText();
      el.note.textContent = noteText();
      el.minusRound.disabled = T.round >= T.total;
      el.plusRound.disabled = T.total >= LIM.roundsMax;
    }
  }

  /** 計時中每一格畫面都重畫，圓環才會平順前進 */
  function frame() {
    rafId = 0;
    if (T.mode !== 'running') return;
    paint(false);
    rafId = requestAnimationFrame(frame);
  }

  function kickFrame() {
    if (!rafId && T.mode === 'running') rafId = requestAnimationFrame(frame);
  }

  // ======================================================================
  //  待機畫面的快速設定
  // ======================================================================
  function paintQuick() {
    el.intVal.textContent = S.interval;
    el.rndVal.textContent = S.infinite ? '∞' : S.rounds;
    el.infBtn.setAttribute('aria-pressed', String(S.infinite));
    el.rndStepper.classList.toggle('off', S.infinite);
    el.totalHint.textContent = S.infinite
      ? `每 ${S.interval} 秒提醒一次，直到按下結束`
      : `總時間 ${fmt(S.interval * S.rounds)}`;
  }

  function quickChanged() {
    store.saveSettings();
    paintQuick();
    if (T.mode === 'idle') {
      loadIdle();
      el.app.dataset.infinite = String(isInfinite());
      paint(true);
    }
  }

  /** 按一下執行一次，按住不放會連續執行（調秒數、輪數用） */
  function holdRepeat(btn, fn) {
    let delay = 0;
    let repeat = 0;
    const stop = () => {
      clearTimeout(delay);
      clearInterval(repeat);
      delay = repeat = 0;
    };
    btn.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      stop();
      fn();
      delay = setTimeout(() => {
        repeat = setInterval(fn, 90);
      }, 420);
    });
    ['pointerup', 'pointerleave', 'pointercancel', 'blur'].forEach((type) => btn.addEventListener(type, stop));
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (!e.repeat) fn();
      }
    });
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // ======================================================================
  //  底部面板
  // ======================================================================
  const openSheets = [];

  function openSheet(sheet) {
    if (openSheets.includes(sheet)) return;
    sheet.hidden = false;
    void sheet.offsetWidth; // 先讓瀏覽器算出起始位置，滑入動畫才會播放
    sheet.classList.add('open');
    openSheets.push(sheet);
    const body = sheet.querySelector('.sheet-body');
    if (body) body.scrollTop = 0;
  }

  function closeSheet(sheet) {
    const i = openSheets.indexOf(sheet);
    if (i < 0) return;
    openSheets.splice(i, 1);
    sheet.classList.remove('open');
    if (document.activeElement && sheet.contains(document.activeElement)) document.activeElement.blur();
    if (sheet === el.settingsSheet) {
      audio.stopPreview();
      clearInterval(diagTimer);
    }
    if (sheet === el.confirmSheet) settleConfirm(false);
    setTimeout(() => {
      if (!sheet.classList.contains('open')) sheet.hidden = true;
    }, 380);
  }

  let confirmDone = null;
  function settleConfirm(answer) {
    const done = confirmDone;
    confirmDone = null;
    if (done) done(answer);
  }

  /** 確認對話框。回傳 Promise：按確定＝true，按取消＝false */
  function confirmSheet(opts) {
    settleConfirm(false);
    el.cfTitle.textContent = opts.title;
    el.cfMsg.textContent = opts.message || '';
    el.cfMsg.hidden = !opts.message;
    el.cfOk.textContent = opts.ok;
    el.cfCancel.textContent = opts.cancel || '取消';
    return new Promise((resolve) => {
      confirmDone = resolve;
      openSheet(el.confirmSheet);
    });
  }

  // ======================================================================
  //  設定頁
  // ======================================================================
  function setSwitch(btn, on) {
    btn.setAttribute('aria-checked', String(!!on));
  }

  function setSlider(input, value, output) {
    input.value = value;
    input.style.setProperty('--fill', value + '%');
    output.textContent = value + '%';
  }

  function fillOptions(listEl, items, key) {
    listEl.textContent = '';
    items.forEach((item) => {
      listEl.append(h('button', {
        class: 'opt', type: 'button', role: 'radio', 'data-id': item.id,
        onclick: () => {
          S[key] = item.id;
          store.saveSettings();
          syncSettings();
          audio.unlock();
          audio.preview(key, item.id);
        },
      },
      h('span', { class: 'opt-mark' }, icon('check')),
      h('span', { class: 'opt-text' }, h('b', { text: item.name }), h('small', { text: item.desc })),
      h('span', { class: 'opt-play' }, icon('speaker'))));
    });
  }

  function markOptions(listEl, id) {
    listEl.querySelectorAll('.opt').forEach((row) => {
      row.setAttribute('aria-checked', String(row.dataset.id === id));
    });
  }

  function syncVoices() {
    const status = audio.speechStatus();
    const options = audio.voiceOptions();
    el.voiceSel.textContent = '';
    el.voiceSel.append(h('option', { value: '', text: '系統預設' }));
    options.forEach((v) => el.voiceSel.append(h('option', { value: v.uri, text: v.name })));
    el.voiceSel.value = options.some((v) => v.uri === S.voiceURI) ? S.voiceURI : '';
    el.voiceRow.hidden = options.length < 2;
    el.voiceTest.disabled = status === 'none';
    el.voiceHint.hidden = status === 'ok';
    el.voiceHint.textContent = status === 'none'
      ? '這個瀏覽器不支援語音播報，請改用「提示聲」。'
      : '這台裝置找不到中文語音，播報可能沒有聲音。';
  }

  function syncSettings() {
    el.modeSeg.querySelectorAll('button').forEach((b) => {
      b.setAttribute('aria-checked', String(b.dataset.mode === S.mode));
    });
    el.modeHint.textContent = {
      cue: '每輪結束時播放提示聲。',
      voice: '每輪結束時語音播報「翻面，第幾次」，快結束時會提醒還剩幾輪。',
      both: '先響提示聲，接著語音播報「翻面，第幾次」，快結束時會提醒還剩幾輪。',
    }[S.mode];
    markOptions(el.cueList, sounds.cue(S.cue).id);
    markOptions(el.finishList, sounds.finish(S.finish).id);
    setSlider(el.cueVol, S.cueVolume, el.cueVolVal);
    setSlider(el.voiceVol, S.voiceVolume, el.voiceVolVal);
    setSwitch(el.swPrewarn, S.prewarn);
    setSwitch(el.swMuted, S.playWhenMuted);
    setSwitch(el.swAutoLog, S.autoLog);
    const hint = muteHintText();
    el.muteHint.textContent = hint;
    el.muteHint.hidden = !hint;
    syncVoices();
    paintDiag();
  }

  /** iPhone 上，目前的設定在「手機靜音模式」下會不會聽不到提示聲？會的話回傳要顯示的提醒 */
  function muteHintText() {
    if (!IS_IOS) return '';
    // playback＝不受靜音模式影響；其他情況（關閉了該選項，或這台裝置不支援設定）都會被靜音模式擋掉
    if (audio.sessionType() === 'playback') return '';
    return '手機開著靜音模式時，聽不到提示聲與結束音樂。';
  }

  // ---------- 聲音檢查 ----------
  let diagTimer = 0;
  function paintDiag() {
    if (el.diag.open) el.diagText.textContent = audio.diagnostics();
  }

  function bindSwitch(btn, key, after) {
    btn.addEventListener('click', () => {
      S[key] = !S[key];
      store.saveSettings();
      setSwitch(btn, S[key]);
      if (after) after();
    });
  }

  function initSettings() {
    fillOptions(el.cueList, sounds.cues, 'cue');
    fillOptions(el.finishList, sounds.finishes, 'finish');

    el.modeSeg.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        S.mode = b.dataset.mode;
        store.saveSettings();
        syncSettings();
        audio.unlock();
        // 在點擊當下直接試聽；對 iPhone 來說這同時「解鎖」了之後的自動語音播報
        if (S.mode === 'cue') audio.preview('cue', S.cue);
        else audio.speak(SAMPLE_TEXT);
      });
    });

    el.cueVol.addEventListener('input', () => {
      S.cueVolume = Number(el.cueVol.value);
      setSlider(el.cueVol, S.cueVolume, el.cueVolVal);
      audio.applyVolume();
    });
    el.cueVol.addEventListener('change', () => {
      store.saveSettings();
      audio.unlock();
      audio.preview('cue', S.cue);
    });
    el.voiceVol.addEventListener('input', () => {
      S.voiceVolume = Number(el.voiceVol.value);
      setSlider(el.voiceVol, S.voiceVolume, el.voiceVolVal);
    });
    el.voiceVol.addEventListener('change', () => {
      store.saveSettings();
      audio.speak(SAMPLE_TEXT);
    });
    el.voiceSel.addEventListener('change', () => {
      S.voiceURI = el.voiceSel.value;
      store.saveSettings();
      audio.speak(SAMPLE_TEXT);
    });
    el.voiceTest.addEventListener('click', () => {
      audio.unlock();
      if (S.voiceVolume <= 0) toast('語音音量目前是 0');
      audio.speak(SAMPLE_TEXT);
    });

    bindSwitch(el.swPrewarn, 'prewarn', () => {
      if (S.prewarn) {
        audio.unlock();
        audio.preview('tick');
      }
    });
    bindSwitch(el.swMuted, 'playWhenMuted', () => {
      audio.applySession();
      syncSettings();
    });
    bindSwitch(el.swAutoLog, 'autoLog');
    el.mutedRow.hidden = !('audioSession' in navigator); // 只有支援的裝置（iPhone）才顯示

    el.cueTest.addEventListener('click', () => {
      audio.unlock();
      audio.preview('cue', S.cue);
      setTimeout(paintDiag, 300);
    });
    el.diag.addEventListener('toggle', paintDiag);
    el.diagCopy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(audio.diagnostics());
        toast('已複製診斷資訊');
      } catch (_) {
        toast('無法複製，請直接把這個畫面截圖', 3600);
      }
    });

    audio.onvoices = syncVoices;
    syncSettings();
  }

  // ======================================================================
  //  料理紀錄
  // ======================================================================
  /** 評分星星：亮的幾顆 + 暗的幾顆 */
  function starsEl(n) {
    return h('span', { class: 'stars-text', role: 'img', 'aria-label': `${n} 顆星` },
      h('span', { text: '★'.repeat(n) }),
      h('span', { class: 'off', text: '★'.repeat(5 - n) }));
  }

  function recMeta(r) {
    return `每 ${r.intervalSec} 秒 × ${r.roundsDone} 輪 · ${fmt(r.activeSec)}` + (r.endedBy === 'manual' ? ' · 手動結束' : '');
  }

  function recTitle(r) {
    return [r.cut || '尚未填寫部位', r.thicknessCm ? `${r.thicknessCm} 公分` : '', r.doneness].filter(Boolean).join(' · ');
  }

  function renderHistory() {
    const all = store.records.all();
    el.histCount.textContent = all.length ? `共 ${all.length} 筆` : '';
    el.histEmpty.hidden = all.length > 0;
    [el.csvBtn, el.backupBtn].forEach((b) => {
      b.disabled = all.length === 0;
    });

    el.histList.textContent = '';
    all.forEach((r) => {
      el.histList.append(h('button', { class: 'rec', type: 'button', onclick: () => openEditor(r.id) },
        h('div', { class: 'rec-top' },
          h('span', { text: fmtDate(r.startedAt) }),
          r.rating ? starsEl(r.rating) : h('span', { class: 'tag', text: '待評分' })),
        h('div', { class: 'rec-title' + (r.cut ? '' : ' dim'), text: recTitle(r) }),
        h('div', { class: 'rec-meta', text: recMeta(r) }),
        r.note ? h('div', { class: 'rec-note', text: r.note }) : null));
    });

    const best = store.records.best().slice(0, 5);
    el.bestCard.hidden = best.length === 0;
    el.bestList.textContent = '';
    best.forEach((r) => {
      el.bestList.append(h('button', { class: 'best-row', type: 'button', onclick: () => applyRecord(r) },
        h('b', { text: r.cut + (r.thicknessCm ? ` ${r.thicknessCm} 公分` : '') }),
        h('span', { text: `${r.intervalSec} 秒 × ${r.roundsDone} 輪` }),
        h('span', { class: 'stars-text', text: `★${r.rating}` }),
        icon('chev')));
    });
  }

  /** 把某次紀錄的間隔與輪數套用到計時器 */
  function applyRecord(r) {
    if (T.mode === 'running' || T.mode === 'paused') {
      toast('計時中無法套用設定');
      return;
    }
    S.interval = clamp(r.intervalSec, LIM.intervalMin, LIM.intervalMax);
    S.rounds = clamp(r.roundsDone || r.roundsPlanned || S.rounds, LIM.roundsMin, LIM.roundsMax);
    S.infinite = false;
    store.saveSettings();
    paintQuick();
    openSheets.slice().forEach(closeSheet);
    backToIdle();
    toast(`已套用：每 ${S.interval} 秒 × ${S.rounds} 輪`);
  }

  // ---------- 編輯一筆紀錄 ----------
  const ed = { id: null, cut: '', thickness: null, doneness: '', rating: 0 };

  function chip(label, pressed, onclick, extra) {
    return h('button', { class: 'chip' + (extra ? ' ' + extra : ''), type: 'button', 'aria-pressed': String(!!pressed), text: label, onclick });
  }

  function renderEditor() {
    const cuts = store.records.knownCuts();
    const custom = !el.edCutCustom.hidden;
    if (ed.cut && !cuts.includes(ed.cut) && !custom) cuts.push(ed.cut);

    el.edCuts.textContent = '';
    cuts.forEach((name) => {
      el.edCuts.append(chip(name, !custom && ed.cut === name, () => {
        ed.cut = ed.cut === name && !custom ? '' : name;
        el.edCutCustom.hidden = true;
        renderEditor();
      }));
    });
    el.edCuts.append(chip('＋ 自訂', custom, () => {
      el.edCutCustom.hidden = false;
      el.edCutCustom.value = '';
      ed.cut = '';
      renderEditor();
      el.edCutCustom.focus();
    }, 'add'));

    el.edThick.textContent = ed.thickness == null ? '—' : ed.thickness.toFixed(1);

    el.edDoneness.textContent = '';
    store.DONENESS.forEach((name) => {
      el.edDoneness.append(chip(name, ed.doneness === name, () => {
        ed.doneness = ed.doneness === name ? '' : name;
        renderEditor();
      }));
    });

    el.edStars.textContent = '';
    for (let n = 1; n <= 5; n++) {
      el.edStars.append(h('button', {
        class: 'star' + (n <= ed.rating ? ' on' : ''), type: 'button', role: 'radio',
        'aria-checked': String(n === ed.rating), 'aria-label': `${n} 顆星`,
        onclick: () => {
          ed.rating = ed.rating === n ? 0 : n; // 再點一次同一顆星＝清除評分
          renderEditor();
        },
      }, icon('star')));
    }
  }

  function openEditor(id) {
    const r = store.records.get(id);
    if (!r) return;
    Object.assign(ed, { id, cut: r.cut, thickness: r.thicknessCm, doneness: r.doneness, rating: r.rating });
    el.edSummary.textContent = `${fmtDate(r.startedAt)} · ${recMeta(r)}`;
    el.edNote.value = r.note;
    el.edCutCustom.hidden = true;
    el.edCutCustom.value = '';
    renderEditor();
    openSheet(el.editorSheet);
  }

  function initHistory() {
    el.edCutCustom.addEventListener('input', () => {
      ed.cut = el.edCutCustom.value.trim();
    });
    // 這兩顆按鈕在可捲動的面板裡，用一般點擊就好（按住連續調整容易在滑動時誤觸）
    el.edThickMinus.addEventListener('click', () => {
      if (ed.thickness == null) return;
      ed.thickness = ed.thickness <= 0.5 ? null : ed.thickness - 0.5;
      renderEditor();
    });
    el.edThickPlus.addEventListener('click', () => {
      ed.thickness = ed.thickness == null ? 2 : Math.min(10, ed.thickness + 0.5);
      renderEditor();
    });

    el.edSave.addEventListener('click', () => {
      store.records.update(ed.id, {
        cut: ed.cut, thicknessCm: ed.thickness, doneness: ed.doneness, rating: ed.rating, note: el.edNote.value,
      });
      closeSheet(el.editorSheet);
      renderHistory();
      toast('已儲存');
    });
    el.edApply.addEventListener('click', () => {
      const r = store.records.get(ed.id);
      if (r) applyRecord(r);
    });
    el.edDelete.addEventListener('click', async () => {
      const yes = await confirmSheet({ title: '刪除這筆紀錄？', message: '刪除後無法復原。', ok: '刪除' });
      if (!yes) return;
      store.records.remove(ed.id);
      if (T.result && T.result.recordId === ed.id) {
        T.result.recordId = null;
        paint(true);
      }
      closeSheet(el.editorSheet);
      renderHistory();
      toast('已刪除');
    });

    el.csvBtn.addEventListener('click', () => {
      exportFile(`steak-log-${stamp()}.csv`, 'text/csv', store.records.toCSV());
    });
    el.backupBtn.addEventListener('click', () => {
      exportFile(`steak-backup-${stamp()}.json`, 'application/json', store.records.toJSON());
    });
    el.restoreBtn.addEventListener('click', () => el.restoreFile.click());
    el.restoreFile.addEventListener('change', async () => {
      const file = el.restoreFile.files && el.restoreFile.files[0];
      el.restoreFile.value = '';
      if (!file) return;
      try {
        const result = store.records.importJSON(await file.text());
        renderHistory();
        toast(`已還原 ${result.added} 筆` + (result.skipped ? `，略過 ${result.skipped} 筆重複或無效的資料` : ''), 4000);
      } catch (_) {
        toast('這個檔案不是有效的備份檔', 3600);
      }
    });
  }

  function stamp() {
    const d = new Date();
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  }

  /** 匯出檔案：手機優先用系統的「分享」（可存到檔案、AirDrop、寄信），其他情況直接下載 */
  async function exportFile(name, mime, text) {
    const blob = new Blob([text], { type: mime + ';charset=utf-8' });
    const touch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    if (touch && navigator.canShare && typeof File === 'function') {
      try {
        const file = new File([blob], name, { type: mime });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: name });
          return;
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return; // 使用者自己取消分享
      }
    }
    const url = URL.createObjectURL(blob);
    const link = h('a', { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // ======================================================================
  //  事件與啟動
  // ======================================================================
  function initEvents() {
    el.startBtn.addEventListener('click', start);
    el.againBtn.addEventListener('click', start);
    el.pauseBtn.addEventListener('click', pause);
    el.resumeBtn.addEventListener('click', resume);
    el.minusRound.addEventListener('click', () => adjustRounds(-1));
    el.plusRound.addEventListener('click', () => adjustRounds(1));
    el.backBtn.addEventListener('click', backToIdle);

    el.endBtn.addEventListener('click', async () => {
      // 計時不會因為跳出確認而停下來，手忙時按錯也不會亂掉節奏
      const yes = await confirmSheet({ title: '結束這次計時？', ok: '結束並記錄', cancel: '繼續計時' });
      if (yes) finish('manual');
    });
    el.endPausedBtn.addEventListener('click', () => finish('manual'));
    el.discardBtn.addEventListener('click', async () => {
      const yes = await confirmSheet({ title: '放棄這次計時？', message: '不會留下紀錄。', ok: '放棄', cancel: '返回' });
      if (yes && T.mode === 'paused') backToIdle();
    });
    el.logBtn.addEventListener('click', () => {
      if (!T.result) return;
      if (!T.result.recordId) {
        const rec = store.records.add(T.result.data);
        if (!rec) return;
        T.result.recordId = rec.id;
        paint(true);
      }
      openEditor(T.result.recordId);
    });

    holdRepeat(el.intMinus, () => {
      S.interval = clamp(S.interval - 1, LIM.intervalMin, LIM.intervalMax);
      quickChanged();
    });
    holdRepeat(el.intPlus, () => {
      S.interval = clamp(S.interval + 1, LIM.intervalMin, LIM.intervalMax);
      quickChanged();
    });
    holdRepeat(el.rndMinus, () => {
      S.rounds = clamp(S.rounds - 1, LIM.roundsMin, LIM.roundsMax);
      quickChanged();
    });
    holdRepeat(el.rndPlus, () => {
      S.rounds = clamp(S.rounds + 1, LIM.roundsMin, LIM.roundsMax);
      quickChanged();
    });
    el.infBtn.addEventListener('click', () => {
      S.infinite = !S.infinite;
      quickChanged();
    });

    el.settingsBtn.addEventListener('click', () => {
      syncSettings();
      openSheet(el.settingsSheet);
      clearInterval(diagTimer);
      diagTimer = setInterval(paintDiag, 1000); // 設定頁開著時，診斷資訊每秒更新
    });
    el.historyBtn.addEventListener('click', () => {
      renderHistory();
      openSheet(el.historySheet);
    });

    // 面板：點背景或「完成／取消」關閉
    document.querySelectorAll('.sheet').forEach((sheet) => {
      sheet.querySelectorAll('[data-close]').forEach((btn) => {
        btn.addEventListener('click', () => closeSheet(sheet));
      });
    });
    el.cfOk.addEventListener('click', () => {
      settleConfirm(true);
      closeSheet(el.confirmSheet);
    });
    el.cfCancel.addEventListener('click', () => closeSheet(el.confirmSheet));

    el.dial.addEventListener('animationend', (e) => {
      if (e.animationName === 'banner') el.dial.classList.remove('flip');
    });

    // 電腦鍵盤：空白鍵開始／暫停／繼續，Esc 關閉面板
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && openSheets.length) {
        closeSheet(openSheets[openSheets.length - 1]);
        return;
      }
      const typing = /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(e.target.tagName);
      if (e.code !== 'Space' || typing || openSheets.length || e.repeat) return;
      e.preventDefault();
      if (T.mode === 'running') pause();
      else if (T.mode === 'paused') resume();
      else start();
    });

    // 從背景回到前景：重新要求螢幕常亮，並立刻對上真實時間
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (wake.wanted) wake.on();
      if (T.mode === 'running') {
        tick();
        kickFrame();
      }
    });
  }

  /** 註冊 Service Worker（離線可用、可加到主畫面），並在設定頁顯示目前的版本 */
  function initOffline() {
    if (!('serviceWorker' in navigator) || !location.protocol.startsWith('http')) return;
    navigator.serviceWorker.register('sw.js').catch(() => {});
    if (!window.caches) return;
    const showVersion = () => {
      caches.keys().then((keys) => {
        const key = keys.filter((k) => k.startsWith('steak-timer-')).sort().pop();
        if (key) el.about.textContent = `版本 ${key.replace('steak-timer-', '')} · 計時中會讓螢幕保持常亮。設定與紀錄只存在這台裝置。`;
      }).catch(() => {});
    };
    showVersion();
    navigator.serviceWorker.ready.then(() => setTimeout(showVersion, 1500)).catch(() => {});
  }

  initEvents();
  initSettings();
  initHistory();
  paintQuick();
  loadIdle();
  setMode('idle');
  initOffline();

  // 提供給自動化測試與除錯用（在瀏覽器主控台輸入 SteakTimer.debug 可查看計時狀態）
  ST.debug = { state: T, tick };
})();
