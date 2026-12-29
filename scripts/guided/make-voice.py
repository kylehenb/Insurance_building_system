"""Records what the guided inspection says with no signal (tech spec 32).

lines.json comes from allLines() in lib/guided-inspection/guide.ts, printed as JSON.
  python make-voice.py lines.json <folder of kokoro-int8-en-v0_19> public/guided/v1

Once the app is in use, change the output folder's version when the lines
change (GUIDED_FILES in app/guided/call.ts), so phones fetch the new ones.
Needs: pip install "sherpa-onnx<2" soundfile numpy, and ffmpeg.
Voice: Kokoro "bf_emma" (British, Apache 2.0).
"""
import json, os, subprocess, sys, tempfile
from multiprocessing import Pool

import numpy as np
import sherpa_onnx
import soundfile as sf

tts = None


def load(model):
    global tts
    tts = sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(model=sherpa_onnx.OfflineTtsModelConfig(
        kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
            model=f'{model}/model.int8.onnx', voices=f'{model}/voices.bin', tokens=f'{model}/tokens.txt', data_dir=f'{model}/espeak-ng-data'),
        num_threads=1)))


def record(line):
    """One line as mp3, with the silence trimmed."""
    a = tts.generate(line.replace('\u2019', "'"), sid=7, speed=1.08)
    x = np.array(a.samples)
    loud = np.where(np.abs(x) > 0.01)[0]
    x = x[max(0, loud[0] - 300): loud[-1] + 1200]
    x = x / np.abs(x).max() * 0.85
    with tempfile.TemporaryDirectory() as tmp:
        sf.write(f'{tmp}/a.wav', x, a.sample_rate)
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', f'{tmp}/a.wav', '-b:a', '48k', f'{tmp}/a.mp3'], check=True)
        return open(f'{tmp}/a.mp3', 'rb').read()


if __name__ == '__main__':
    lines, model, out = json.load(open(sys.argv[1])), sys.argv[2], sys.argv[3]
    with Pool(min(3, os.cpu_count() or 1), load, [model]) as pool:
        sounds = pool.map(record, lines, chunksize=4)
    index, at = {}, 0
    for line, data in zip(lines, sounds):
        index[line] = [at, len(data)]
        at += len(data)
    open(f'{out}/voice.bin', 'wb').write(b''.join(sounds))
    json.dump(index, open(f'{out}/voice.json', 'w'))
    print(len(lines), 'lines', round(at / 1e6, 1), 'MB')
