"""Records the voice test's spoken lines.

lines.json comes from allLines() in lib/guided-voice/speech.ts:
  a two-line script printing JSON.stringify(allLines()), bundled with npx esbuild --bundle --platform=node, > lines.json
  python make-voice.py lines.json <folder of vits-piper-en_GB-cori-medium> public/voice-test/v2

Needs: pip install "sherpa-onnx<2" soundfile numpy, and ffmpeg.
Voice: Piper "cori" (British, trained on public domain LibriVox recordings).
"""
import json, os, subprocess, sys, tempfile
import numpy as np, sherpa_onnx, soundfile as sf

lines, model, out = json.load(open(sys.argv[1])), sys.argv[2], sys.argv[3]
name = os.path.basename(model.rstrip('/')).replace('vits-piper-', '')
tts = sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(model=sherpa_onnx.OfflineTtsModelConfig(
    vits=sherpa_onnx.OfflineTtsVitsModelConfig(model=f'{model}/{name}.onnx', tokens=f'{model}/tokens.txt', data_dir=f'{model}/espeak-ng-data'), num_threads=4)))
index, pack = {}, b''
with tempfile.TemporaryDirectory() as tmp:
    for i, line in enumerate(lines):
        a = tts.generate(line, sid=0, speed=1.0)
        x = np.array(a.samples)
        loud = np.where(np.abs(x) > 0.01)[0]
        x = x[max(0, loud[0] - 300): loud[-1] + 900]
        x = x / np.abs(x).max() * 0.85
        wav, mp3 = f'{tmp}/{i}.wav', f'{tmp}/{i}.mp3'
        sf.write(wav, x, a.sample_rate)
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', wav, '-b:a', '40k', mp3], check=True)
        data = open(mp3, 'rb').read()
        index[line] = [len(pack), len(data)]
        pack += data
open(f'{out}/voice.bin', 'wb').write(pack)
json.dump(index, open(f'{out}/voice.json', 'w'))
print(len(lines), 'lines', round(len(pack) / 1e6, 1), 'MB')
