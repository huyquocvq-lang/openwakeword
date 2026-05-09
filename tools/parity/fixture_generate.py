"""
Generate deterministic test fixtures for the parity harness.

We don't ship a real "hey jarvis" recording (licensing + size). Instead we
build a synthetic fixture that exercises the full pipeline without ever
crossing the wake-word threshold — what we actually validate is *frame-level
score parity* between Python reference and runtime devices, not detection.

The fixture has three contiguous regions so embedding/wakeword sliding
windows traverse different signal types:
  0.0 - 2.0 s  silence (low-amplitude noise)
  2.0 - 5.0 s  20 Hz amplitude-modulated tone with formant-like pattern
  5.0 - 8.0 s  pink-noise-ish background

Output is a 16 kHz mono int16 WAV with a fixed RNG seed.

Usage:
    python fixture_generate.py --out fixture.wav
"""

import argparse
from pathlib import Path

import numpy as np
from scipy.io import wavfile


SAMPLE_RATE = 16000
SEED = 0xCAFEBABE


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--out', required=True, type=Path)
    p.add_argument('--duration', type=float, default=8.0,
                   help='Total seconds (default 8.0).')
    args = p.parse_args()

    rng = np.random.default_rng(SEED)
    total_samples = int(args.duration * SAMPLE_RATE)
    t = np.arange(total_samples) / SAMPLE_RATE

    out = np.zeros(total_samples, dtype=np.float32)

    # 0..2s: silence with tiny dither
    s1 = (t < 2.0)
    out[s1] = rng.normal(0.0, 0.001, size=s1.sum()).astype(np.float32)

    # 2..5s: AM-modulated 800 Hz carrier, 20 Hz envelope
    s2 = (t >= 2.0) & (t < 5.0)
    carrier = 0.3 * np.sin(2 * np.pi * 800 * t[s2])
    envelope = 0.5 + 0.5 * np.sin(2 * np.pi * 20 * t[s2])
    out[s2] = (carrier * envelope).astype(np.float32)

    # 5..end: filtered noise
    s3 = (t >= 5.0)
    base = rng.normal(0.0, 0.1, size=s3.sum()).astype(np.float32)
    # Cheap 1-pole low-pass to make it more pink-ish
    alpha = 0.85
    pink = np.empty_like(base)
    pink[0] = base[0]
    for i in range(1, len(base)):
        pink[i] = alpha * pink[i - 1] + (1 - alpha) * base[i]
    out[s3] = pink * 0.5

    pcm = np.clip(out * 32767, -32768, 32767).astype(np.int16)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    wavfile.write(args.out, SAMPLE_RATE, pcm)
    print(f'[fixture] wrote {args.out} ({len(pcm)} samples, '
          f'{len(pcm)/SAMPLE_RATE:.2f} s, peak={np.abs(pcm).max()})')


if __name__ == '__main__':
    main()
