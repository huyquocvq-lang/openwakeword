# Parity harness — react-native-openwakeword

Verifies that the Python reference pipeline, the Android Java pipeline
(`WakeWordEngine.java`), and the iOS Swift pipeline (`WakeWordEngine.swift`)
produce the same wake-word score series for the same PCM input.

The harness only enforces *numerical* parity. Detection thresholds, cooldowns,
and event throttling are JS-layer / module-layer concerns and are tested
separately in `react-native-openwakeword/__tests__`.

## Pieces

| File | Role |
| --- | --- |
| `fixture_generate.py` | Builds a deterministic 16 kHz mono int16 WAV (silence + tone + noise) seeded with a fixed RNG value. Repeatable across machines. |
| `python_reference.py` | Reference pipeline — same numerics as Java/Swift modules. Emits per-frame JSON: `{frame, score, mel_min, mel_max, embedding_norm, ready}`. |
| `compare.py` | Diffs a reference JSON against a runtime JSON. Fails if score / mel / embedding diffs cross fixed tolerances. |
| `run_parity.sh` | One-command entrypoint. With `RUNTIME=device.json` it also runs `compare.py`. |

## Requirements

```sh
pip install numpy scipy onnxruntime
```

## Run the reference (no device)

```sh
cd tools/parity
./run_parity.sh
# wrote out/fixture.wav and out/reference.json
```

## Run a full device comparison

1. Instrument the test app to capture per-frame scores from the runtime side
   and write them to a JSON file matching the schema below.

   The simplest path is to push a fixture WAV onto the device, replace
   `AudioCapture` with a file-fed loop for the test build (1280-sample
   chunks at audio-clock pace), and have `WakeWordEngine` push each score
   into an in-memory list. Dump the list once `stop()` is called.

   Schema per record (`device.json`):
   ```json
   [
     {"frame": 0, "score": 0.0, "mel_min": -7.99, "mel_max": -7.99,
      "embedding_norm": 0.0, "ready": false},
     {"frame": 92, "score": 0.0009, "mel_min": -2.31, "mel_max": 1.42,
      "embedding_norm": 38.7, "ready": true}
   ]
   ```

2. Pull the JSON off the device:

   ```sh
   # Android
   adb pull /sdcard/Download/oww_runtime_scores.json device.json

   # iOS — use Xcode Devices > Container > Documents
   ```

3. Run the comparison:

   ```sh
   RUNTIME=device.json ./run_parity.sh
   # ...
   # [compare] PASS
   ```

## Tolerances

`compare.py` enforces:

| Metric | Max | Mean |
| --- | --- | --- |
| `|score_diff|` | `0.01` | `0.001` |
| `|mel_max_diff|` | `0.5` | — |
| `|emb_norm_diff|` | `1.0` | — |

These are tight enough to catch any real numerical regression (e.g. a missed
`/32768`, a wrong post-norm, a flipped tensor axis) while leaving headroom
for the bit-rounding differences that ONNX Runtime's CPU EP can introduce
across iOS/Android builds.

## Expected reference output (sanity check)

For the canonical 8-second fixture the reference produces ~98 frames; ready
frames span post-warmup chunks (~frame 92 onward — 76 mel frames + 16
embeddings of warmup). Score values stay below `0.01` since the fixture
contains no actual wake word.
