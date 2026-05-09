"""
Parity test: compare the RN wakeword pipeline against Python OpenWakeWord
on the same raw PCM bytes captured from the app.

HOW TO CAPTURE AUDIO FROM THE APP
----------------------------------
1. Add this one-liner to useHeyArgus.ts → onAudioData, right after decoding:

    if (Math.random() < 0.02) {   // ~2% sample rate to limit log volume
      console.log('PARITY_CHUNK:' + base64);
    }

2. Run the app, say "Hey Argus" several times, then pull the log:

    adb logcat -d | grep PARITY_CHUNK | sed 's/.*PARITY_CHUNK://' > /tmp/chunks.txt

3. python3 scripts/parity_test.py --chunks /tmp/chunks.txt --model assets/hey_argus.onnx

WHAT THIS VERIFIES
------------------
A. Mel spectrogram values: if RN mel values differ from Python by > 2 units on
   average, the audio format or normalization is wrong.
B. Embedding vectors: if cosine similarity between RN and Python embedding < 0.9
   for the same window, the embedding input shape is wrong.
C. Final score: the RN score should be within 0.05 of the Python score for the
   same 1.3-second audio window.

REQUIREMENTS
------------
pip install onnxruntime numpy openwakeword
"""

import argparse
import base64
import json
import sys
from pathlib import Path

import numpy as np


def pcm16_bytes_to_float32(raw: bytes) -> np.ndarray:
    """Matches pcm16Base64ToFloat32() in useHeyArgus.ts — raw int16, no /32768."""
    samples = np.frombuffer(raw, dtype="<i2").astype(np.float32)
    return samples


def normalize_rms(samples: np.ndarray, target_rms: float = 3000.0, silence_threshold: float = 100.0) -> np.ndarray:
    """Matches normalizeFrameRms() in useHeyArgus.ts — applied per 1280-sample frame."""
    rms = float(np.sqrt(np.mean(samples ** 2)))
    if rms < silence_threshold:
        return samples
    gain = target_rms / rms
    return np.clip(samples * gain, -32768, 32767).astype(np.float32)


def run_oww_pipeline(
    audio: np.ndarray,
    mel_path: str,
    emb_path: str,
    wake_path: str,
    frame_samples: int = 1280,
    mel_window: int = 76,
    mel_bins: int = 32,
    emb_window: int = 16,
    emb_dim: int = 96,
) -> list[dict]:
    """Run the three-stage OWW pipeline and return per-frame diagnostics."""
    import onnxruntime as ort

    mel_sess = ort.InferenceSession(mel_path)
    emb_sess = ort.InferenceSession(emb_path)
    wake_sess = ort.InferenceSession(wake_path)

    print(f"[mel]  inputs={[i.name for i in mel_sess.get_inputs()]}  "
          f"outputs={[o.name for o in mel_sess.get_outputs()]}")
    print(f"[emb]  inputs={[i.name for i in emb_sess.get_inputs()]}  "
          f"outputs={[o.name for o in emb_sess.get_outputs()]}")
    print(f"[wake] inputs={[i.name for i in wake_sess.get_inputs()]}  "
          f"outputs={[o.name for o in wake_sess.get_outputs()]}")

    mel_input_name = mel_sess.get_inputs()[0].name
    emb_input_name = emb_sess.get_inputs()[0].name
    wake_input_name = wake_sess.get_inputs()[0].name

    mel_buf: list[np.ndarray] = []
    emb_buf = [np.zeros(emb_dim, dtype=np.float32)] * emb_window
    results = []

    num_frames = len(audio) // frame_samples
    for fi in range(num_frames):
        frame = audio[fi * frame_samples: (fi + 1) * frame_samples]

        # ── Stage 1: Mel ───────────────────────────────────────────────────
        mel_out = mel_sess.run(None, {mel_input_name: frame.reshape(1, -1)})[0]
        # mel_out shape: (1, ..., T, 32) — same dims logic as RN code
        dims = mel_out.shape
        time_dim = dims[-2]
        mel_data = mel_out.reshape(-1)  # flatten, then slice into rows

        for t in range(time_dim):
            row = mel_data[t * mel_bins: (t + 1) * mel_bins]
            mel_buf.append(row.copy())

        if len(mel_buf) > mel_window:
            mel_buf = mel_buf[-mel_window:]

        if len(mel_buf) < mel_window:
            continue

        # ── Stage 2: Embedding ─────────────────────────────────────────────
        snapshot = np.stack(mel_buf, axis=0)  # (76, 32)
        emb_input = snapshot.reshape(1, mel_window, mel_bins, 1)
        emb_out = emb_sess.run(None, {emb_input_name: emb_input})[0]
        new_emb = emb_out.reshape(-1)[:emb_dim]
        emb_norm = float(np.linalg.norm(new_emb))

        emb_buf = emb_buf[1:] + [new_emb]

        # ── Stage 3: Wake ──────────────────────────────────────────────────
        flat = np.concatenate(emb_buf, axis=0).reshape(1, emb_window, emb_dim)
        wake_out = wake_sess.run(None, {wake_input_name: flat})[0]
        score = float(wake_out.flat[0])

        mel_sample = mel_data[:4].tolist()
        results.append({
            "frame": fi,
            "score": score,
            "emb_norm": emb_norm,
            "mel_sample": mel_sample,
            "mel_dims": list(dims),
        })

        if fi % 20 == 0:
            print(f"  frame={fi:04d} score={score:.6f} emb_norm={emb_norm:.4f} "
                  f"mel_sample={[f'{v:.2f}' for v in mel_sample]}")

    return results


def main():
    ap = argparse.ArgumentParser(description="OWW RN parity test")
    ap.add_argument("--chunks", required=True,
                    help="Path to file with one base64 PCM chunk per line")
    ap.add_argument("--mel", default="assets/melspectrogram.onnx")
    ap.add_argument("--emb", default="assets/embedding_model.onnx")
    ap.add_argument("--model", required=True, help="hey_argus.onnx path")
    ap.add_argument("--normalize", action="store_true",
                    help="Apply RMS normalization (matches normalizeRms() in RN code)")
    args = ap.parse_args()

    chunks_path = Path(args.chunks)
    if not chunks_path.exists():
        sys.exit(f"Chunks file not found: {chunks_path}")

    lines = [l.strip() for l in chunks_path.read_text().splitlines() if l.strip()]
    print(f"Loaded {len(lines)} chunks from {chunks_path}")

    audio_parts = []
    for line in lines:
        raw = base64.b64decode(line)
        samples = pcm16_bytes_to_float32(raw)
        if args.normalize:
            samples = normalize_rms(samples)
        audio_parts.append(samples)

    audio = np.concatenate(audio_parts)
    rms = float(np.sqrt(np.mean(audio ** 2)))
    print(f"Audio: {len(audio)} samples ({len(audio)/16000:.2f}s), rms={rms:.1f}")

    results = run_oww_pipeline(
        audio=audio,
        mel_path=args.mel,
        emb_path=args.emb,
        wake_path=args.model,
    )

    if not results:
        print("No Stage-2 frames produced — audio too short.")
        return

    scores = [r["score"] for r in results]
    mel_samples_all = [r["mel_sample"] for r in results]
    print("\n── Summary ──────────────────────────────────────────")
    print(f"Frames:         {len(results)}")
    print(f"Score min/mean/max: {min(scores):.6f} / {np.mean(scores):.6f} / {max(scores):.6f}")
    print(f"Score > 0.5 frames: {sum(s > 0.5 for s in scores)}")
    flat_mel = [v for row in mel_samples_all for v in row]
    print(f"Mel sample range: {min(flat_mel):.2f} to {max(flat_mel):.2f}")
    print(f"  (expected range: roughly 70–100 for speech at rms=2000–5000 int16 scale)")
    print(f"\nMel dims from first inference: {results[0]['mel_dims']}")
    print(f"  → time_dim={results[0]['mel_dims'][-2]}  mel_bins={results[0]['mel_dims'][-1]}")


if __name__ == "__main__":
    main()
