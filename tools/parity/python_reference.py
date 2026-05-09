"""
Python reference implementation of the react-native-openwakeword pipeline.

Mirrors the numerics used by the Android (`WakeWordEngine.java`) and iOS
(`WakeWordEngine.swift`) modules so its score series can be diff'd against
runtime captures from devices.

Pipeline:
    PCM int16 mono 16 kHz
        -> /32768 -> float [-1, 1]
        -> melspectrogram.onnx
        -> (x / 10) + 2 post-norm
        -> sliding window 76 mel frames
        -> embedding_model.onnx -> 96-dim
        -> sliding window 16 embeddings
        -> hey_jarvis_v0.1.onnx -> sigmoid score

For every 1280-sample chunk this script emits one record:
    {frame, score, mel_min, mel_max, embedding_norm, ready}

`ready` indicates whether all three sliding windows are full (matches the
mobile pipeline's behaviour of suppressing the first ~1.3 s of scores).

Usage:
    python python_reference.py --wav fixture.wav --models <models_dir> --out ref.json
"""

import argparse
import json
import math
from collections import deque
from pathlib import Path

import numpy as np
import onnxruntime as ort
from scipy.io import wavfile


SAMPLE_RATE = 16000
FRAME_SIZE = 1280       # 80 ms
MEL_BINS = 32
EMBEDDING_WINDOW = 76
EMBEDDING_DIM = 96
WAKEWORD_WINDOW = 16


def load_wav(path: Path) -> np.ndarray:
    """Load a 16 kHz mono int16 WAV. Raises if format is wrong."""
    sr, data = wavfile.read(path)
    if sr != SAMPLE_RATE:
        raise ValueError(f'Expected {SAMPLE_RATE} Hz, got {sr} Hz at {path}')
    if data.dtype != np.int16:
        raise ValueError(f'Expected int16, got {data.dtype} at {path}')
    if data.ndim == 2:
        data = data[:, 0]  # downmix to mono
    return data


def make_session(path: Path) -> ort.InferenceSession:
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_BASIC
    return ort.InferenceSession(str(path), sess_options=opts, providers=['CPUExecutionProvider'])


def run_pipeline(audio: np.ndarray, models_dir: Path) -> list[dict]:
    mel_sess = make_session(models_dir / 'melspectrogram.onnx')
    emb_sess = make_session(models_dir / 'embedding_model.onnx')
    ww_sess = make_session(models_dir / 'hey_jarvis_v0.1.onnx')

    mel_in = mel_sess.get_inputs()[0].name
    emb_in = emb_sess.get_inputs()[0].name
    ww_in = ww_sess.get_inputs()[0].name

    mel_buffer: deque[np.ndarray] = deque(maxlen=EMBEDDING_WINDOW)
    emb_buffer: deque[np.ndarray] = deque(maxlen=WAKEWORD_WINDOW)

    n_frames = len(audio) // FRAME_SIZE
    results: list[dict] = []

    for fi in range(n_frames):
        chunk = audio[fi * FRAME_SIZE:(fi + 1) * FRAME_SIZE].astype(np.float32) / 32768.0

        # Stage 1: mel — input shape [1, samples], output [1, 1, time, 32]
        mel_out = mel_sess.run(None, {mel_in: chunk[np.newaxis, :]})[0]
        # Apply (x / 10) + 2 post-norm
        post = mel_out[0, 0] / 10.0 + 2.0          # shape (time, 32)
        for row in post:
            mel_buffer.append(row.copy())

        ready = False
        score = 0.0
        emb_norm = 0.0
        mel_min = float(np.min(post)) if post.size else 0.0
        mel_max = float(np.max(post)) if post.size else 0.0

        if len(mel_buffer) == EMBEDDING_WINDOW:
            window = np.stack(list(mel_buffer), axis=0)         # (76, 32)
            emb_input = window.reshape(1, EMBEDDING_WINDOW, MEL_BINS, 1).astype(np.float32)
            emb_out = emb_sess.run(None, {emb_in: emb_input})[0]
            embedding = emb_out.reshape(-1)[:EMBEDDING_DIM].astype(np.float32)
            emb_buffer.append(embedding)
            emb_norm = float(np.linalg.norm(embedding))

            if len(emb_buffer) == WAKEWORD_WINDOW:
                ww_input = np.stack(list(emb_buffer), axis=0).reshape(
                    1, WAKEWORD_WINDOW, EMBEDDING_DIM
                ).astype(np.float32)
                ww_out = ww_sess.run(None, {ww_in: ww_input})[0]
                score = float(ww_out.flat[0])
                ready = True

        results.append({
            'frame': fi,
            'score': score,
            'mel_min': mel_min,
            'mel_max': mel_max,
            'embedding_norm': emb_norm,
            'ready': ready,
        })

    return results


def main():
    p = argparse.ArgumentParser(description='Reference openwakeword pipeline')
    p.add_argument('--wav', required=True, type=Path, help='16 kHz mono int16 WAV input')
    p.add_argument('--models', required=True, type=Path, help='Directory containing the 3 ONNX models')
    p.add_argument('--out', required=True, type=Path, help='Path for the JSON score series output')
    args = p.parse_args()

    audio = load_wav(args.wav)
    print(f'[ref] audio: {len(audio)} samples ({len(audio)/SAMPLE_RATE:.2f} s)')

    results = run_pipeline(audio, args.models)
    print(f'[ref] frames: {len(results)}')

    ready_scores = [r['score'] for r in results if r['ready']]
    if ready_scores:
        print(f'[ref] score range (post-warmup): '
              f'min={min(ready_scores):.6f} '
              f'mean={sum(ready_scores)/len(ready_scores):.6f} '
              f'max={max(ready_scores):.6f}')

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(results, indent=2))
    print(f'[ref] wrote {args.out}')


if __name__ == '__main__':
    main()
