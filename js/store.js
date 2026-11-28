/* 資料儲存：使用者設定與料理紀錄
 *
 * 全部存在這台裝置瀏覽器的 localStorage（本機儲存空間），不會上傳到任何伺服器。
 * 注意：iPhone 上「Safari 分頁」與「加到主畫面的 App」是兩份獨立的儲存空間，
 *       紀錄不會互通，所以請固定從主畫面的 App 使用。
 */
(function () {
  'use strict';

  const ST = (window.SteakTimer = window.SteakTimer || {});

  const SETTINGS_KEY = 'steak-timer:v2:settings';
  const RECORDS_KEY = 'steak-timer:v2:records';
  const LEGACY_KEYS = ['steak-timer-settings']; // 第一版的設定，格式不同，直接清掉

  /** 可調整範圍 */
  const LIMITS = Object.freeze({ intervalMin: 5, intervalMax: 90, roundsMin: 1, roundsMax: 99 });

  /** 預設值 */
  const DEFAULTS = Object.freeze({
    interval: 15,        // 每輪秒數
    rounds: 20,          // 總輪數
    infinite: false,     // 無限循環
    mode: 'both',        // 每輪提示方式：cue 提示聲｜voice 語音｜both 兩者
    cue: 'beep',         // 提示聲音效
    finish: 'fanfare',   // 結束音樂
    cueVolume: 100,      // 提示聲音量 0–100
    voiceVolume: 100,    // 語音音量 0–100
    voice: 'f1',         // 語音的人聲（語音包代號，見 voicemap.js）
    prewarn: true,       // 最後 3 秒預告音
    playWhenMuted: true, // iPhone 靜音模式下仍發出聲音
    autoLog: true,       // 自動記錄每次料理
  });

  const DEFAULT_CUTS = ['菲力', '肋眼', '紐約客', '沙朗', '牛小排', '翼板'];
  const DONENESS = ['一分', '三分', '五分', '七分', '全熟'];
  const MAX_RECORDS = 5000;

  // ---------- 底層讀寫 ----------
  // localStorage 在無痕模式或被停用時會丟出例外，所以包一層保護；失敗時退回記憶體（關掉就消失）。
  const memory = Object.create(null);

  function read(key) {
    try {
      const raw = window.localStorage.getItem(key);
      if (raw != null) return raw;
    } catch (_) { /* 讀不到就用記憶體中的值 */ }
    return key in memory ? memory[key] : null;
  }

  function write(key, value) {
    memory[key] = value;
    try {
      window.localStorage.setItem(key, value);
      return true;
    } catch (_) {
      return false;
    }
  }

  const pad = (n) => String(n).padStart(2, '0');
  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

  function toInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? clamp(n, min, max) : fallback;
  }

  // ---------- 設定 ----------
  /** 把讀進來的資料整理成合法的設定物件（缺少或不合法的欄位一律用預設值） */
  function sanitizeSettings(raw) {
    const s = Object.assign({}, DEFAULTS);
    if (!raw || typeof raw !== 'object') return s;
    s.interval = toInt(raw.interval, LIMITS.intervalMin, LIMITS.intervalMax, DEFAULTS.interval);
    s.rounds = toInt(raw.rounds, LIMITS.roundsMin, LIMITS.roundsMax, DEFAULTS.rounds);
    s.cueVolume = toInt(raw.cueVolume, 0, 100, DEFAULTS.cueVolume);
    s.voiceVolume = toInt(raw.voiceVolume, 0, 100, DEFAULTS.voiceVolume);
    ['infinite', 'prewarn', 'playWhenMuted', 'autoLog'].forEach((k) => {
      if (typeof raw[k] === 'boolean') s[k] = raw[k];
    });
    if (['cue', 'voice', 'both'].includes(raw.mode)) s.mode = raw.mode;
    ['cue', 'finish', 'voice'].forEach((k) => {
      if (typeof raw[k] === 'string' && raw[k].length <= 40) s[k] = raw[k];
    });
    return s;
  }

  function loadSettings() {
    try {
      return sanitizeSettings(JSON.parse(read(SETTINGS_KEY) || 'null'));
    } catch (_) {
      return sanitizeSettings(null);
    }
  }

  /** 目前的設定。其他模組都直接讀寫這個物件，改完呼叫 saveSettings() 存檔。 */
  const settings = loadSettings();

  function saveSettings() {
    return write(SETTINGS_KEY, JSON.stringify(settings));
  }

  try {
    LEGACY_KEYS.forEach((k) => window.localStorage.removeItem(k));
  } catch (_) { /* 沒有也沒關係 */ }

  // ---------- 料理紀錄 ----------
  function newId() {
    return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  /** 把一筆紀錄整理成固定格式；資料不合法時回傳 null（匯入備份時用來過濾） */
  function sanitizeRecord(r) {
    if (!r || typeof r !== 'object') return null;
    const time = Date.parse(r.startedAt);
    if (!Number.isFinite(time)) return null;

    const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const num = (v, min, max) => {
      const n = Number(v);
      return v != null && v !== '' && Number.isFinite(n) ? clamp(n, min, max) : null;
    };
    const id = str(r.id, 40);
    const thickness = num(r.thicknessCm, 0.5, 10);
    const interval = num(r.intervalSec, 1, 600);
    const planned = num(r.roundsPlanned, 1, 999);
    const rating = num(r.rating, 0, 5);

    return {
      id: /^[A-Za-z0-9_-]+$/.test(id) ? id : newId(),
      startedAt: new Date(time).toISOString(),
      intervalSec: interval == null ? DEFAULTS.interval : Math.round(interval),
      roundsPlanned: planned == null ? null : Math.round(planned), // null＝無限循環
      roundsDone: Math.round(num(r.roundsDone, 0, 9999) || 0),
      activeSec: Math.round(num(r.activeSec, 0, 86400) || 0),      // 實際計時秒數（不含暫停）
      pausedSec: Math.round(num(r.pausedSec, 0, 86400) || 0),
      endedBy: r.endedBy === 'manual' ? 'manual' : 'auto',
      cut: str(r.cut, 20),                                         // 部位
      thicknessCm: thickness == null ? null : Math.round(thickness * 2) / 2,
      doneness: str(r.doneness, 10),                               // 成品熟度
      rating: rating == null ? 0 : Math.round(rating),             // 0＝尚未評分
      note: str(r.note, 300),
    };
  }

  function loadRecords() {
    try {
      const list = JSON.parse(read(RECORDS_KEY) || '[]');
      return Array.isArray(list) ? list.map(sanitizeRecord).filter(Boolean) : [];
    } catch (_) {
      return [];
    }
  }

  let list = loadRecords();
  const persist = () => write(RECORDS_KEY, JSON.stringify(list));

  function localParts(iso) {
    const d = new Date(iso);
    return {
      date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
    };
  }

  /** CSV 儲存格：需要時加引號；文字若以 = + - @ 開頭，前面補單引號，避免 Excel 當成公式執行 */
  function csvCell(v) {
    let s = v == null ? '' : String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  const records = {
    /** 全部紀錄，新的在前 */
    all() {
      return list.slice().sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    },

    get(id) {
      return list.find((r) => r.id === id) || null;
    },

    add(data) {
      const rec = sanitizeRecord(Object.assign({}, data, { id: newId() }));
      if (!rec) return null;
      list.push(rec);
      if (list.length > MAX_RECORDS) list = this.all().slice(0, MAX_RECORDS);
      persist();
      return rec;
    },

    update(id, patch) {
      const i = list.findIndex((r) => r.id === id);
      if (i < 0) return null;
      const next = sanitizeRecord(Object.assign({}, list[i], patch, { id }));
      if (!next) return null;
      list[i] = next;
      persist();
      return next;
    },

    remove(id) {
      const before = list.length;
      list = list.filter((r) => r.id !== id);
      if (list.length !== before) persist();
    },

    /** 部位選項：預設部位 + 曾經自訂過的部位 */
    knownCuts() {
      const cuts = DEFAULT_CUTS.slice();
      this.all().forEach((r) => {
        if (r.cut && !cuts.includes(r.cut)) cuts.push(r.cut);
      });
      return cuts;
    },

    /** 每個「部位＋厚度」組合中評分最高的一筆（同分取較新的），用來找出自己的最佳參數 */
    best() {
      const top = new Map();
      this.all().forEach((r) => {
        if (!r.cut || !r.rating) return;
        const key = r.cut + '|' + (r.thicknessCm == null ? '' : r.thicknessCm);
        const cur = top.get(key);
        if (!cur || r.rating > cur.rating) top.set(key, r);
      });
      return Array.from(top.values()).sort(
        (a, b) => b.rating - a.rating || b.startedAt.localeCompare(a.startedAt)
      );
    },

    /** 匯出成 CSV（開頭加 BOM，Windows 的 Excel 才能正確顯示中文） */
    toCSV() {
      const head = ['日期', '時間', '部位', '厚度(cm)', '間隔(秒)', '完成輪數', '設定輪數',
        '計時(秒)', '暫停(秒)', '結束方式', '熟度', '評分', '備註'];
      const rows = this.all().map((r) => {
        const p = localParts(r.startedAt);
        return [p.date, p.time, r.cut, r.thicknessCm, r.intervalSec, r.roundsDone,
          r.roundsPlanned == null ? '無限' : r.roundsPlanned, r.activeSec, r.pausedSec,
          r.endedBy === 'manual' ? '手動結束' : '自動完成', r.doneness, r.rating || '', r.note];
      });
      return '﻿' + [head].concat(rows).map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
    },

    /** 匯出完整備份（JSON），可用 importJSON 還原 */
    toJSON() {
      return JSON.stringify({
        app: 'steak-timer', version: 2, exportedAt: new Date().toISOString(), records: this.all(),
      }, null, 2);
    },

    /** 還原備份：只加入目前沒有的紀錄，不會覆蓋現有資料。回傳 { added, skipped } */
    importJSON(text) {
      const data = JSON.parse(text);
      const incoming = Array.isArray(data) ? data : data && data.records;
      if (!Array.isArray(incoming)) throw new Error('備份檔格式不正確');
      const ids = new Set(list.map((r) => r.id));
      let added = 0;
      let skipped = 0;
      incoming.slice(0, MAX_RECORDS).forEach((item) => {
        const rec = sanitizeRecord(item);
        if (!rec || ids.has(rec.id)) {
          skipped += 1;
          return;
        }
        ids.add(rec.id);
        list.push(rec);
        added += 1;
      });
      if (added) persist();
      return { added, skipped };
    },
  };

  ST.store = { settings, saveSettings, records, LIMITS, DEFAULTS, DONENESS };
})();
