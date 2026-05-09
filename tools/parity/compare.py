"""
Diff two score JSON files emitted by `python_reference.py` (one for the
reference, one captured from a runtime device — see README.md for capture
instructions).

Fail criteria (exit non-zero):
  - max|score_diff|         > 0.01
  - mean|score_diff|        > 0.001
  - max|mel_diff|           > 0.5
  - max|emb_norm_diff|      > 1.0

Detection-event timestamp deltas are reported only — not enforced — since
they depend on cooldown timing in the runtime module.

Usage:
    python compare.py --reference ref.json --runtime device.json
"""

import argparse
import json
import sys
from pathlib import Path

# Tolerances: ONNX over CPU is bit-exact on the same model file. Cross-platform
# diffs may arise from chunking / threading; keep tolerance tight but not zero.
SCORE_MAX_DIFF = 0.01
SCORE_MEAN_DIFF = 0.001
MEL_MAX_DIFF = 0.5
EMB_NORM_MAX_DIFF = 1.0


def load_json(path: Path) -> list[dict]:
    return json.loads(path.read_text())


def align(ref: list[dict], runtime: list[dict]) -> list[tuple[dict, dict]]:
    """Pair frames by `frame` index, dropping unmatched ends."""
    ref_by_idx = {r['frame']: r for r in ref}
    runtime_by_idx = {r['frame']: r for r in runtime}
    common = sorted(set(ref_by_idx) & set(runtime_by_idx))
    return [(ref_by_idx[i], runtime_by_idx[i]) for i in common]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--reference', required=True, type=Path)
    ap.add_argument('--runtime', required=True, type=Path)
    args = ap.parse_args()

    ref = load_json(args.reference)
    rt = load_json(args.runtime)

    if not ref or not rt:
        sys.exit('[compare] one of the inputs is empty')

    pairs = align(ref, rt)
    if not pairs:
        sys.exit('[compare] no matching frames between reference and runtime')

    score_diffs = []
    mel_max_diffs = []
    mel_min_diffs = []
    emb_norm_diffs = []
    ready_mismatches = 0

    for r, x in pairs:
        if not (r['ready'] and x['ready']):
            # Compare warmup frames only on shape, not value
            if r['ready'] != x['ready']:
                ready_mismatches += 1
            continue
        score_diffs.append(abs(r['score'] - x['score']))
        mel_max_diffs.append(abs(r['mel_max'] - x['mel_max']))
        mel_min_diffs.append(abs(r['mel_min'] - x['mel_min']))
        emb_norm_diffs.append(abs(r['embedding_norm'] - x['embedding_norm']))

    if not score_diffs:
        sys.exit('[compare] no ready frames in either input')

    def stats(name, vals):
        return (
            f'{name:18s} max={max(vals):.6f}  '
            f'mean={sum(vals)/len(vals):.6f}  n={len(vals)}'
        )

    print(f'[compare] paired frames: {len(pairs)}, ready: {len(score_diffs)}')
    print(f'[compare] {stats("score |diff|", score_diffs)}')
    print(f'[compare] {stats("mel_max |diff|", mel_max_diffs)}')
    print(f'[compare] {stats("mel_min |diff|", mel_min_diffs)}')
    print(f'[compare] {stats("emb_norm |diff|", emb_norm_diffs)}')
    if ready_mismatches:
        print(f'[compare] WARNING: ready-flag mismatches = {ready_mismatches}')

    failures = []
    if max(score_diffs) > SCORE_MAX_DIFF:
        failures.append(f'score max diff {max(score_diffs):.6f} > {SCORE_MAX_DIFF}')
    if (sum(score_diffs) / len(score_diffs)) > SCORE_MEAN_DIFF:
        failures.append(f'score mean diff {sum(score_diffs)/len(score_diffs):.6f} > {SCORE_MEAN_DIFF}')
    if max(mel_max_diffs) > MEL_MAX_DIFF:
        failures.append(f'mel_max diff {max(mel_max_diffs):.6f} > {MEL_MAX_DIFF}')
    if max(emb_norm_diffs) > EMB_NORM_MAX_DIFF:
        failures.append(f'emb_norm diff {max(emb_norm_diffs):.6f} > {EMB_NORM_MAX_DIFF}')

    if failures:
        print('\n[compare] FAIL:')
        for f in failures:
            print(f'  - {f}')
        sys.exit(1)

    print('\n[compare] PASS')


if __name__ == '__main__':
    main()
