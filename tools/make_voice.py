#!/usr/bin/env python3
"""產生計時器的語音檔（voice/*.mp3）與句子位置表（js/voicemap.js）。

為什麼需要這個工具
    iPhone 上「系統語音」和「網頁合成的提示聲」是兩條會互搶輸出的管道，
    所以語音改成預先合成好的音檔，和提示聲走同一條管道播放。
    每一種人聲是一個 mp3：把所有句子接在一起（中間留空白），App 播放時只取其中一段。

需要的東西
    pip install sherpa-onnx numpy scipy pypinyin
    ffmpeg（要有 libmp3lame）
    語音合成模型 Kokoro v1.1-zh（Apache-2.0 授權），下載後解壓縮：
      https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_1.tar.bz2
    （選用）語音辨識模型 SenseVoice，用來自動檢查每一句有沒有念對：
      https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.tar.bz2

用法
    python3 tools/make_voice.py --model 路徑/kokoro-multi-lang-v1_1 --asr 路徑/sherpa-onnx-sense-voice-...

想換人聲：改下面 PACKS 裡的 sid（模型內建 100 多種聲音，編號 3 以後是中文）。
想改句子：改 phrases()；句子代號要和 js/audio.js 裡用到的一致。
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import wave

import numpy as np

# 每一種人聲：代號、顯示名稱、模型裡的聲音編號、語速
PACKS = [
    {'id': 'f1', 'name': '女聲', 'sid': 21, 'speed': 1.08},
    {'id': 'm1', 'name': '男聲', 'sid': 81, 'speed': 1.04},
]

RATE = 24000        # 輸出取樣率（Kokoro 的原生取樣率）
GAP = 0.25          # 句子之間的空白（秒）。App 取用時前後會多取幾十毫秒，空白要夠寬
LEAD = 0.30         # 檔案開頭的空白（mp3 的頭幾個影格解碼時可能不完整）
TARGET_RMS = 0.18   # 每句調到一致的響度
CEILING = 0.84      # 峰值上限（壓縮成 mp3 後波形會再高一點，所以要留空間，否則會破音）

CN = '零一二三四五六七八九'


def numeral(n):
    """1～99 的中文數字：1→一、10→十、12→十二、20→二十、99→九十九"""
    tens = ('' if n < 20 else CN[n // 10]) + '十' if n >= 10 else ''
    ones = CN[n % 10] if n % 10 or n < 10 else ''
    return tens + ones


def phrases():
    """回傳 [(代號, 要念的文字)]。合成模型吃簡體字，所以這裡用簡體；右邊註解是對應的正體。"""
    items = [
        ('start', '开始计时'),           # 開始計時（單獨兩個字的「開始」太短，合成出來容易含糊）
        ('done', '计时完成'),            # 計時完成
        ('left2', '翻面，还剩两轮'),      # 翻面，還剩兩輪
        ('last', '翻面，最后一轮'),       # 翻面，最後一輪
        ('flip', '翻面'),               # 翻面（超過 99 次時只說這句）
    ]
    items += [(f'n{n:03d}', f'翻面，第{numeral(n)}次') for n in range(1, 100)]  # 翻面，第 N 次
    return items


# ---------------------------------------------------------------- 合成與辨識
def make_tts(model_dir):
    import sherpa_onnx
    m = model_dir
    kokoro = sherpa_onnx.OfflineTtsKokoroModelConfig(
        model=f'{m}/model.onnx', voices=f'{m}/voices.bin', tokens=f'{m}/tokens.txt',
        data_dir=f'{m}/espeak-ng-data', dict_dir=f'{m}/dict',
        lexicon=f'{m}/lexicon-us-en.txt,{m}/lexicon-zh.txt')
    cfg = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(kokoro=kokoro, num_threads=os.cpu_count() or 2),
        rule_fsts=','.join(f'{m}/{f}' for f in ('date-zh.fst', 'number-zh.fst', 'phone-zh.fst')),
        max_num_sentences=1)
    if not cfg.validate():
        sys.exit('語音合成模型的設定無效，請確認 --model 路徑')
    tts = sherpa_onnx.OfflineTts(cfg)
    if tts.sample_rate != RATE:
        sys.exit(f'模型的取樣率是 {tts.sample_rate}，請把 RATE 改成一致')

    def synth(text, sid, speed):
        audio = tts.generate(text, sid=sid, speed=speed)
        return np.asarray(audio.samples, dtype=np.float32)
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
        stream.accept_waveform(RATE, np.concatenate([pad, s, pad]))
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
def polish(samples):
    """把一句話整理成可以直接播放的片段：去掉頭尾空白、讓人聲在手機喇叭上更清楚、響度一致。"""
    from scipy import signal
    s = samples.astype(np.float64)

    # 1. 去掉頭尾的空白，只留一點點
    level = np.abs(s)
    loud = np.where(level > max(0.008, 0.03 * level.max()))[0]
    if len(loud) == 0:
        raise ValueError('合成結果是空的')
    a = max(0, loud[0] - int(RATE * 0.015))
    b = min(len(s), loud[-1] + int(RATE * 0.06))
    s = s[a:b]

    # 2. 濾掉 110 Hz 以下（手機喇叭發不出來，只會白白占用音量），並把 3 kHz 附近稍微提高（咬字更清楚）
    s = signal.sosfilt(signal.butter(2, 110, 'highpass', fs=RATE, output='sos'), s)
    f0, gain_db, q = 3000.0, 3.5, 0.9
    amp = 10 ** (gain_db / 40)
    w0 = 2 * np.pi * f0 / RATE
    alpha = np.sin(w0) / (2 * q)
    bq = [1 + alpha * amp, -2 * np.cos(w0), 1 - alpha * amp]
    aq = [1 + alpha / amp, -2 * np.cos(w0), 1 - alpha / amp]
    s = signal.lfilter(np.array(bq) / aq[0], np.array(aq) / aq[0], s)

    # 3. 響度調到一致；超過上限的尖峰用平滑的方式壓下來（不是硬切，避免破音）
    s *= TARGET_RMS / max(1e-9, float(np.sqrt(np.mean(s ** 2))))
    knee = 0.72
    over = np.abs(s) > knee
    s[over] = np.sign(s[over]) * (knee + (CEILING - knee) * np.tanh((np.abs(s[over]) - knee) / (CEILING - knee)))

    # 4. 頭尾淡入淡出，避免「啪」的雜音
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


def read_mp3(path):
    """用 ffmpeg 把 mp3 解回波形（用來檢查壓縮後的成品）"""
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-f', 'f32le', '-ac', '1', '-ar', str(RATE), '-'],
                         check=True, capture_output=True).stdout
    return np.frombuffer(raw, dtype='<f4')


# ---------------------------------------------------------------- 主流程
def build_pack(pack, synth, hear, out_dir, bitrate):
    print(f"\n== {pack['id']}（{pack['name']}，聲音編號 {pack['sid']}）")
    clips = []
    retried = []
    for seg_id, text in phrases():
        best = None
        # 念錯時換個語速、或在句尾加句號重試，取第一個辨識正確的；都不對就留最接近的
        for factor, tail in ((1.0, ''), (0.94, ''), (1.06, ''), (1.0, '。'), (0.88, ''), (0.94, '。'), (1.12, '')):
            clip = polish(synth(text + tail, pack['sid'], pack['speed'] * factor))
            if hear is None:
                best = (0, clip, '', (factor, tail))
                break
            heard = hear(clip)
            miss = distance(pinyin(text), pinyin(heard))
            if best is None or miss < best[0]:
                best = (miss, clip, heard, (factor, tail))
            if miss == 0:
                break
        if best[3] != (1.0, ''):
            retried.append(f'{text}（語速 ×{best[3][0]}{"，加句號" if best[3][1] else ""}）')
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
        return read_mp3(mp3)

    # 壓縮成 mp3 後波形的峰值會變高；如果超過安全範圍，就把整體音量調小一點再壓一次
    decoded = encode(sprite)
    peak = float(np.abs(decoded).max())
    if peak > 0.95:
        sprite = sprite * (0.93 / peak)
        clips = [(seg_id, text, clip * (0.93 / peak)) for seg_id, text, clip in clips]
        decoded = encode(sprite)

    # 檢查壓縮後的成品：位置有沒有跑掉、每一句是否仍然念對
    probe_id = clips[0][0]
    start = int(segs[probe_id][0] * RATE)
    ref = clips[0][2]
    window = decoded[max(0, start - 2400): start + len(ref) + 2400]
    shift = (int(np.argmax(np.correlate(window, ref, 'valid'))) - min(2400, start)) / RATE * 1000
    wrong = 0
    if hear is not None:
        for seg_id, text, _ in clips:
            a = int((segs[seg_id][0] - 0.05) * RATE)
            b = int((segs[seg_id][0] + segs[seg_id][1] + 0.07) * RATE)
            heard = hear(decoded[a:b])
            if distance(pinyin(text), pinyin(heard)):
                wrong += 1
                print(f'   ⚠ 壓縮後 {seg_id} 「{text}」辨識成「{heard}」')
    peak = float(np.abs(decoded).max())
    print(f'   {len(clips)} 句，總長 {len(sprite) / RATE:.0f} 秒，檔案 {os.path.getsize(mp3) / 1024:.0f} KB，'
          f'峰值 {peak:.2f}，壓縮後位置偏移 {shift:+.0f} ms'
          + (f'，壓縮後辨識不符 {wrong} 句' if hear is not None else '，未做辨識檢查')
          + (f'，換語速重試 {len(retried)} 句' if retried else ''))
    return {'name': pack['name'], 'file': f"voice/{pack['id']}.mp3", 'segs': segs}


def main():
    ap = argparse.ArgumentParser(description='產生計時器的語音檔')
    ap.add_argument('--model', required=True, help='Kokoro 模型資料夾')
    ap.add_argument('--asr', default='', help='SenseVoice 辨識模型資料夾（選用，用來檢查念得對不對）')
    ap.add_argument('--out', default=os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'), help='專案根目錄')
    ap.add_argument('--bitrate', default='40k', help='mp3 位元率')
    args = ap.parse_args()

    synth = make_tts(args.model)
    hear = make_asr(args.asr)
    packs = {p['id']: build_pack(p, synth, hear, args.out, args.bitrate) for p in PACKS}

    target = os.path.join(args.out, 'js', 'voicemap.js')
    with open(target, 'w', encoding='utf-8') as f:
        f.write('/* 語音包清單：由 tools/make_voice.py 自動產生，請勿手動修改。\n'
                ' * 每個語音包是一個 mp3（所有句子接在一起），segs 記錄每一句的 [開始秒數, 長度秒數]。\n'
                ' * 句子代號：start 開始計時｜done 計時完成｜left2 翻面，還剩兩輪｜last 翻面，最後一輪｜flip 翻面｜nNNN 翻面，第 N 次\n'
                ' * 語音由 Kokoro v1.1-zh 模型（Apache-2.0）合成。\n'
                ' */\n'
                '(function () {\n'
                "  'use strict';\n"
                '  const ST = (window.SteakTimer = window.SteakTimer || {});\n'
                f'  ST.voicePacks = {json.dumps(packs, ensure_ascii=False, separators=(",", ":"))};\n'
                '})();\n')
    print(f'\n已寫入 {os.path.relpath(target)}')


if __name__ == '__main__':
    main()
