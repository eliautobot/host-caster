# Makes vad-frames.json: the loudness (dBFS) of every 20 ms frame of a few calls made from REAL recorded speech, the
# test voices of alsa-utils (/usr/share/sounds/alsa: "Front Center", "Rear Left", "Side Right", and its Noise.wav),
# mixed with room noise at fixed levels. Only the loudness per frame is kept (small, no audio in the repo); the voice
# activity detection (../vad.ts) works on exactly that. Needs python3 with numpy, and ffmpeg.
#   python3 make-vad-fixtures.py > vad-frames.json
import json, subprocess, sys
import numpy as np

RATE = 16000
FRAME = RATE // 50  # 20 ms
ALSA = '/usr/share/sounds/alsa'

def load(name):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', f'{ALSA}/{name}.wav', '-f', 'f32le', '-ac', '1', '-ar', str(RATE), '-'],
                         check=True, capture_output=True).stdout
    return np.frombuffer(raw, dtype='<f4').astype(np.float64)

def trimmed(x, floor_db=-45):
    # the files carry a little silence around the words: cut it so the gaps below are the real pauses
    loud = [i for i in range(len(x) // FRAME) if 20 * np.log10(max(float(np.sqrt(np.mean(x[i * FRAME:(i + 1) * FRAME] ** 2))), 1e-9)) > floor_db]
    return x[loud[0] * FRAME:(loud[-1] + 1) * FRAME]

voice = {n: trimmed(load(n)) for n in ('Front_Center', 'Rear_Left', 'Side_Right')}
noise_src = load('Noise')

def db(x):
    return 20 * np.log10(max(float(np.sqrt(np.mean(x * x))), 1e-9))

def room(seconds, level_db):
    n = int(seconds * RATE)
    x = np.resize(noise_src, n)
    return x * (10 ** (level_db / 20) / max(np.sqrt(np.mean(x * x)), 1e-9))

def gap(seconds):
    return np.zeros(int(seconds * RATE))

def call(parts, noise_db, gain_db=0.0):
    speech = np.concatenate(parts) * (10 ** (gain_db / 20))
    return speech + room(len(speech) / RATE, noise_db)

def frames(x):
    n = len(x) // FRAME
    return [round(db(x[i * FRAME:(i + 1) * FRAME]), 1) for i in range(n)]

v = voice
scenes = {
    # one sentence with a short pause inside (0.4 s): one utterance
    'quiet-one': call([gap(0.8), v['Front_Center'], gap(0.4), v['Rear_Left'], gap(1.6)], -58),
    # two sentences 1.2 s apart: the first ends on its own
    'quiet-two': call([gap(0.6), v['Front_Center'], gap(1.2), v['Side_Right'], gap(1.6)], -58),
    # a noisy room (fan, street) and a quieter talker
    'noisy': call([gap(1.0), v['Rear_Left'], gap(0.3), v['Side_Right'], gap(1.6)], -40, gain_db=-6),
    # nobody talks: room noise only, with a louder stretch (a door, a car going by)
    'noise-only': np.concatenate([room(1.5, -52), room(0.4, -44), room(1.6, -52)]),
    # someone who keeps talking (short pauses only) for 24 s: the 20 s cap ends it
    'long': call([gap(0.5)] + [p for _ in range(7) for p in (v['Front_Center'], gap(0.25), v['Rear_Left'], gap(0.3), v['Side_Right'], gap(0.35))], -58),
}
out = {'frameMs': 20, 'source': 'alsa-utils test voices, see make-vad-fixtures.py', 'scenes': {k: frames(x) for k, x in scenes.items()}}
json.dump(out, sys.stdout, separators=(',', ':'))
