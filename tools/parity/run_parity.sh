#!/usr/bin/env bash
# CI-friendly entrypoint for the parity harness.
#
# Generates a fixture, runs the Python reference pipeline, and (optionally)
# diffs against a runtime score capture.
#
# Required env:
#   MODELS_DIR  Path to the 3 ONNX files (default: ../../react-native-openwakeword/ios/Resources)
# Optional env:
#   RUNTIME     Path to a runtime score JSON to compare against (skipped if unset)
#   OUT_DIR     Where to drop fixture+ref outputs (default: ./out)

set -euo pipefail

cd "$(dirname "$0")"

MODELS_DIR="${MODELS_DIR:-../../react-native-openwakeword/ios/Resources}"
OUT_DIR="${OUT_DIR:-./out}"
mkdir -p "$OUT_DIR"

FIXTURE="$OUT_DIR/fixture.wav"
REF="$OUT_DIR/reference.json"

python3 fixture_generate.py --out "$FIXTURE"
python3 python_reference.py --wav "$FIXTURE" --models "$MODELS_DIR" --out "$REF"

if [[ -n "${RUNTIME:-}" ]]; then
  python3 compare.py --reference "$REF" --runtime "$RUNTIME"
else
  echo
  echo "[run_parity] reference written to $REF"
  echo "[run_parity] no RUNTIME=... provided; skipping device comparison"
  echo "[run_parity] see README.md for how to capture runtime scores"
fi
