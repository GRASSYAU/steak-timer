#!/usr/bin/env python3
"""產生計時器的語音檔（voice/*.mp3）與句子位置表（js/voicemap.js）。

為什麼需要這個工具
    iPhone 上「系統語音」和「網頁合成的提示聲」是兩條會互搶輸出的管道，
    所以語音改成預先合成好的音檔，和提示聲走同一條管道播放。
    每一種人聲是一個 mp3：把所有句子接在一起（中間留空白），App 播放時只取其中一段。

語音來源
    Google Cloud Text-to-Speech 的臺灣中文語音（cmn-TW）。
    只有「產生音檔」時需要呼叫 Google；App 播放的是產生好的 mp3，不需要金鑰，也不會連到 Google。

需要的東西
    ffmpeg（要有 libmp3lame）、Python 3、numpy
    Google Cloud 專案：啟用 Cloud Text-to-Speech API，並建立一組 API 金鑰
    （選用）語音辨識，用來自動檢查每一句有沒有念對：
      pip install sherpa-onnx pypinyin
      模型 https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.tar.bz2

用法
    export GOOGLE_TTS_KEY=你的金鑰        # 金鑰等同密碼：只放在環境變數，不要寫進任何檔案、不要提交到 Git
    python3 tools/make_voice.py --asr 路徑/sherpa-onnx-sense-voice-...

    合成過的句子會暫存在本機，重跑時不會重複呼叫 Google（調整音量處理時很有用）。

想換人聲：改下面 PACKS 裡的 voice（可用的名稱見 Google 文件，例如 cmn-TW-Wavenet-A／B／C）。
想改句子：改 phrases()；句子代號要和 js/audio.js 裡用到的一致。
"""
import argparse
import base64
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
import wave

import numpy as np

# 每一種人聲：代號、顯示名稱、Google 的語音名稱、語速（1.0＝原速）
PACKS = [
    {'id': 'f1', 'name': '女聲', 'voice': 'cmn-TW-Wavenet-A', 'rate': 1.0},
]

LANG = 'cmn-TW'
RATE = 24000        # 取樣率
GAP = 0.25          # 句子之間的空白（秒）。App 取用時前後會多取幾十毫秒，空白要夠寬
LEAD = 0.30         # 檔案開頭的空白（mp3 的頭幾個影格解碼時可能不完整）
PEAK_MAX = 0.97     # 壓縮成 mp3 後允許的最大峰值（超過就把上限調低重做，避免破音）

# 音量處理：廚房很吵、手機喇叭又小，所以把人聲做得又滿又清楚
#   1. 等化（EQ）：濾掉 110 Hz 以下（手機喇叭發不出來，只會白白占用音量），
#      並把 3 kHz 附近提高一些（咬字更清楚）
#   2. 把整體音量推高到 TARGET_RMS，超過上限的高峰交給限制器平順地壓下來
EQ = 'highpass=f=110,equalizer=f=3000:t=q:w=0.9:g=3.5'
TARGET_RMS = 0.34   # 人聲的平均音量（0～1）。數字越大越響，但高峰被壓得越多、聲音越「扁」
CEILING = 0.88      # 限制器的峰值上限

CN = '零一二三四五六七八九'


def numeral(n):
    """1～99 的中文數字：1→一、10→十、12→十二、20→二十、99→九十九"""
    tens = ('' if n < 20 else CN[n // 10]) + '十' if n >= 10 else ''
    ones = CN[n % 10] if n % 10 or n < 10 else ''
    return tens + ones


def phrases():
    """回傳 [(代號, 要念的文字)]"""
    items = [
        ('start', '開始計時'),
        ('done', '計時完成'),
        ('left2', '翻面，還剩兩輪'),
        ('last', '翻面，最後一輪'),
        ('flip', '翻面'),               # 超過 99 次時只說這句
    ]
    items += [(f'n{n:03d}', f'翻面，第{numeral(n)}次') for n in range(1, 100)]
    return items


# ---------------------------------------------------------------- 合成與辨識
def make_synth(key, cache_dir):
    """回傳 synth(text, voice, rate) -> 波形。結果會暫存，重跑時不重複呼叫 Google。"""
    os.makedirs(cache_dir, exist_ok=True)

    def synth(text, voice, rate):
        name = hashlib.sha1(f'{voice}|{rate}|{RATE}|{text}'.encode()).hexdigest() + '.wav'
        path = os.path.join(cache_dir, name)
        if not os.path.exists(path):
            if not key:
                sys.exit('找不到金鑰：請先設定環境變數 GOOGLE_TTS_KEY')
            body = json.dumps({
                'input': {'text': text},
                'voice': {'languageCode': LANG, 'name': voice},
                'audioConfig': {'audioEncoding': 'LINEAR16', 'sampleRateHertz': RATE, 'speakingRate': rate},
            }).encode()
            req = urllib.request.Request('https://texttospeech.googleapis.com/v1/text:synthesize', data=body,
                                         headers={'X-Goog-Api-Key': key, 'Content-Type': 'application/json'})
            try:
                with urllib.request.urlopen(req, timeout=60) as res:
                    audio = base64.b64decode(json.load(res)['audioContent'])
            except urllib.error.HTTPError as err:
                detail = err.read().decode('utf-8', 'replace')
                try:
                    detail = json.loads(detail)['error']['message']
                except (ValueError, KeyError):
                    pass
                sys.exit(f'Google 語音服務回報錯誤（HTTP {err.code}）：{detail}')
            with open(path, 'wb') as f:
                f.write(audio)
        with wave.open(path, 'rb') as w:
            if w.getframerate() != RATE or w.getnchannels() != 1 or w.getsampwidth() != 2:
                sys.exit('Google 回傳的音訊格式和預期不同')
            return np.frombuffer(w.readframes(w.getnframes()), dtype='<i2').astype(np.float32) / 32768
    return synth


def make_asr(asr_dir):
    """回傳 hear(samples) -> 辨識出的文字；沒有提供辨識模型就回傳 None"""
    if not asr_dir:
        return None
    import sherpa_onnx
    rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=f'{asr_dir}/model.int8.onnx', tokens=f'{asr_dir}/tokens.txt',
        num_threads=os.cpu_count() or 2, use_itn=False, language='zh')

    def hear(samples):
        s = samples / max(1e-6, float(np.abs(samples).max())) * 0.9
        pad = np.zeros(int(RATE * 0.4), dtype=np.float32)
        stream = rec.create_stream()
        stream.accept_waveform(RATE, np.concatenate([pad, s.astype(np.float32), pad]))
        rec.decode_stream(stream)
        return stream.result.text
    return hear


def pinyin(text):
    """不帶聲調的拼音。用拼音比對，同音字（例如 翻面／反面）就不算念錯。"""
    from pypinyin import lazy_pinyin
    return lazy_pinyin(''.join(ch for ch in text if '一' <= ch <= '鿿'))


def distance(a, b):
    """兩個序列的編輯距離"""
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        prev, row[0] = row[0], i
        for j, y in enumerate(b, 1):
            prev, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, prev + (x != y))
    return row[-1]


# ---------------------------------------------------------------- 聲音處理
def trim(samples):
    """去掉頭尾的空白（只留一點點），並做淡入淡出，避免接起來時有「啪」的雜音"""
    s = samples.astype(np.float64)
    level = np.abs(s)
    loud = np.where(level > max(0.004, 0.02 * level.max()))[0]
    if len(loud) == 0:
        raise ValueError('合成結果是空的')
    a = max(0, loud[0] - int(RATE * 0.02))
    b = min(len(s), loud[-1] + int(RATE * 0.07))
    s = s[a:b]
    fade_in, fade_out = int(RATE * 0.004), int(RATE * 0.03)
    s[:fade_in] *= np.linspace(0, 1, fade_in)
    s[-fade_out:] *= np.linspace(1, 0, fade_out)
    return s.astype(np.float32)


def write_wav(path, samples):
    with wave.open(path, 'wb') as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(RATE)
        f.writeframes((np.clip(samples, -1, 1) * 32767).astype('<i2').tobytes())


def read_audio(path):
    """用 ffmpeg 把音檔解回波形（用來檢查壓縮後的成品）"""
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-f', 'f32le', '-ac', '1', '-ar', str(RATE), '-'],
                         check=True, capture_output=True).stdout
    return np.frombuffer(raw, dtype='<f4')


def equalize(samples):
    """用 ffmpeg 做等化（線性濾波，不會改變聲音的時間位置）"""
    out = subprocess.run(['ffmpeg', '-v', 'error', '-f', 'f32le', '-ar', str(RATE), '-ac', '1', '-i', '-',
                          '-af', EQ, '-f', 'f32le', '-ar', str(RATE), '-ac', '1', '-'],
                         input=samples.astype('<f4').tobytes(), check=True, capture_output=True).stdout
    return np.frombuffer(out, dtype='<f4').astype(np.float64)[:len(samples)]


def limit(x, ceiling, lookahead=0.004, release=0.08):
    """限制器：讓波形不超過 ceiling，而且不是硬切（硬切會破音）。

    做法：先算出每個時間點「要乘上多少才不會超過上限」，再往前看幾毫秒，
    在高峰到來之前就開始把音量平順地降下來；高峰過後再慢慢放回去。
    """
    need = np.minimum(1.0, ceiling / np.maximum(np.abs(x), 1e-9))
    ahead_n = max(1, int(RATE * lookahead))
    # 往前看：每一點取「接下來 ahead_n 個取樣」裡最小的增益
    padded = np.concatenate([need, np.ones(ahead_n)])
    ahead = np.lib.stride_tricks.sliding_window_view(padded, ahead_n + 1).min(axis=1)
    # 釋放：增益只能慢慢回升到 1，不能瞬間彈回去（否則音量會忽大忽小）
    coef = 1.0 - np.exp(-1.0 / (RATE * release))
    gain = np.empty_like(ahead)
    cur = 1.0
    for i, a in enumerate(ahead.tolist()):
        cur = a if a < cur else min(a, cur + (1.0 - cur) * coef)
        gain[i] = cur
    # 啟動：對過去 ahead_n 個取樣取平均，讓增益平順地降下來，剛好在高峰那一點降到位
    csum = np.cumsum(np.concatenate([np.full(ahead_n, gain[0]), gain]))
    smooth = (csum[ahead_n:] - csum[:-ahead_n]) / ahead_n
    return x * np.minimum(smooth, need)


def loudness(x, spans, target, ceiling):
    """把人聲的平均音量調到 target：反覆「調整增益 → 限制高峰 → 量音量」直到達標。
    spans 是每一句在 x 裡的 (開始, 長度)，量音量時只看有人聲的部分。"""
    def voiced_rms(y):
        return float(np.sqrt(np.mean(np.concatenate([y[a:a + n] for a, n in spans]) ** 2)))
    drive = target / max(1e-9, voiced_rms(x))
    y = x
    for _ in range(6):
        y = limit(x * drive, ceiling)
        now = voiced_rms(y)
        if abs(now - target) / target < 0.01:
            break
        drive *= target / now
    return y, voiced_rms(y)


# ---------------------------------------------------------------- 主流程
def build_pack(pack, synth, hear, out_dir, bitrate):
    print(f"\n== {pack['id']}（{pack['name']}，{pack['voice']}）")
    clips = []
    retried = []
    for seg_id, text in phrases():
        best = None
        # 辨識不符時換個語速重試，取第一個相符的；都不符就留最接近的
        for factor in (1.0, 0.94, 1.06):
            clip = trim(synth(text, pack['voice'], round(pack['rate'] * factor, 3)))
            if hear is None:
                best = (0, clip, '', factor)
                break
            heard = hear(clip)
            miss = distance(pinyin(text), pinyin(heard))
            if best is None or miss < best[0]:
                best = (miss, clip, heard, factor)
            if miss == 0:
                break
        if best[3] != 1.0:
            retried.append(f'{text}（語速 ×{best[3]}）')
        if best[0]:
            print(f'   ⚠ {seg_id} 「{text}」辨識成「{best[2]}」，請人工確認')
        clips.append((seg_id, text, best[1]))

    # 接成一個長檔，記下每一句的位置
    segs = {}
    parts = [np.zeros(int(RATE * LEAD), dtype=np.float32)]
    cursor = int(RATE * LEAD)
    for seg_id, _, clip in clips:
        segs[seg_id] = [round(cursor / RATE, 3), round(len(clip) / RATE, 3)]
        parts += [clip, np.zeros(int(RATE * GAP), dtype=np.float32)]
        cursor += len(clip) + int(RATE * GAP)
    sprite = np.concatenate(parts)

    os.makedirs(os.path.join(out_dir, 'voice'), exist_ok=True)
    mp3 = os.path.join(out_dir, 'voice', f"{pack['id']}.mp3")

    def encode(samples):
        with tempfile.TemporaryDirectory() as tmp:
            wav = os.path.join(tmp, 'sprite.wav')
            write_wav(wav, samples)
            subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', wav, '-ac', '1', '-ar', str(RATE),
                            '-c:a', 'libmp3lame', '-b:a', bitrate, '-map_metadata', '-1', mp3], check=True)
        return read_audio(mp3)

    # 等化 → 調到目標音量（限制高峰）→ 壓縮成 mp3。
    # mp3 壓縮後波形的峰值會比限制器的上限再高一點；超過安全範圍就把上限調低重做。
    spans = [(int(s * RATE), int(d * RATE)) for s, d in segs.values()]
    equalized = equalize(sprite)
    ceiling = CEILING
    for _ in range(5):
        processed, _ = loudness(equalized, spans, TARGET_RMS, ceiling)
        decoded = encode(processed)
        peak = float(np.abs(decoded).max())
        if peak <= PEAK_MAX:
            break
        ceiling = round(ceiling * PEAK_MAX / peak * 0.985, 3)
    limit = ceiling

    # 檢查成品：位置有沒有跑掉、每一句是否仍然念對、整體有多響
    probe_id, _, ref = clips[0]
    start = int(segs[probe_id][0] * RATE)
    search = int(RATE * 0.1)
    window = decoded[max(0, start - search): start + len(ref) + search]
    shift = (int(np.argmax(np.correlate(window, ref, 'valid'))) - min(search, start)) / RATE * 1000
    voiced = np.concatenate([decoded[int(s * RATE): int((s + d) * RATE)] for s, d in segs.values()])
    rms = float(np.sqrt(np.mean(voiced ** 2)))
    wrong = 0
    if hear is not None:
        for seg_id, text, _ in clips:
            a = int((segs[seg_id][0] - 0.05) * RATE)
            b = int((segs[seg_id][0] + segs[seg_id][1] + 0.07) * RATE)
            heard = hear(decoded[a:b])
            if distance(pinyin(text), pinyin(heard)):
                wrong += 1
                print(f'   ⚠ 壓縮後 {seg_id} 「{text}」辨識成「{heard}」')
    print(f'   {len(clips)} 句，總長 {len(sprite) / RATE:.0f} 秒，檔案 {os.path.getsize(mp3) / 1024:.0f} KB，'
          f'峰值 {peak:.2f}（限制器上限 {limit}），人聲平均音量 {rms:.3f}，位置偏移 {shift:+.0f} ms'
          + (f'，辨識不符 {wrong} 句' if hear is not None else '，未做辨識檢查')
          + (f'，換語速重試 {len(retried)} 句' if retried else ''))

    # 檔名後面加上內容的指紋：語音檔一換，網址就跟著變，瀏覽器不會拿舊的快取檔配上新的位置表
    with open(mp3, 'rb') as f:
        fingerprint = hashlib.sha1(f.read()).hexdigest()[:8]
    return {'name': pack['name'], 'file': f"voice/{pack['id']}.mp3?v={fingerprint}", 'segs': segs}


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description='產生計時器的語音檔')
    ap.add_argument('--asr', default='', help='SenseVoice 辨識模型資料夾（選用，用來檢查念得對不對）')
    ap.add_argument('--out', default=os.path.join(here, '..'), help='專案根目錄')
    # 位元率太低時，mp3 壓縮會讓被限制過的波形峰值回彈得很厲害，反而得把音量調小；64k 是實測後的折衷
    ap.add_argument('--bitrate', default='64k', help='mp3 位元率')
    ap.add_argument('--cache', default=os.path.join(tempfile.gettempdir(), 'steak-timer-voice-cache'),
                    help='合成結果的暫存資料夾')
    args = ap.parse_args()

    synth = make_synth(os.environ.get('GOOGLE_TTS_KEY', '').strip(), args.cache)
    hear = make_asr(args.asr)
    packs = {p['id']: build_pack(p, synth, hear, args.out, args.bitrate) for p in PACKS}

    target = os.path.join(args.out, 'js', 'voicemap.js')
    with open(target, 'w', encoding='utf-8') as f:
        f.write('/* 語音包清單：由 tools/make_voice.py 自動產生，請勿手動修改。\n'
                ' * 每個語音包是一個 mp3（所有句子接在一起），segs 記錄每一句的 [開始秒數, 長度秒數]。\n'
                ' * 句子代號：start 開始計時｜done 計時完成｜left2 翻面，還剩兩輪｜last 翻面，最後一輪｜flip 翻面｜nNNN 翻面，第 N 次\n'
                ' * 語音由 Google Cloud Text-to-Speech 的臺灣中文語音合成。\n'
                ' */\n'
                '(function () {\n'
                "  'use strict';\n"
                '  const ST = (window.SteakTimer = window.SteakTimer || {});\n'
                f'  ST.voicePacks = {json.dumps(packs, ensure_ascii=False, separators=(",", ":"))};\n'
                '})();\n')
    print(f'\n已寫入 {os.path.relpath(target)}')


if __name__ == '__main__':
    main()
