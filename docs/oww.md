# OpenWakeWord Android Integration Guide (Java)

> **Hướng dẫn implementation đầy đủ cho dự án React Native mới**
> Wake word detection offline với "Hey Jarvis" sử dụng OpenWakeWord + ONNX Runtime, viết bằng Java thuần.

---

## Mục Lục

1. [Tổng quan & Kiến trúc](#1-tổng-quan--kiến-trúc)
2. [Yêu cầu & Chuẩn bị](#2-yêu-cầu--chuẩn-bị)
3. [Setup Project](#3-setup-project)
4. [Download & Cài đặt Models](#4-download--cài-đặt-models)
5. [Implementation Java](#5-implementation-java)
   - 5.1. [AudioCapture.java](#51-audiocapturejava)
   - 5.2. [WakeWordEngine.java](#52-wakewordenginejava)
   - 5.3. [WakeWordModule.java](#53-wakewordmodulejava)
   - 5.4. [WakeWordPackage.java](#54-wakewordpackagejava)
6. [Đăng ký Native Module](#6-đăng-ký-native-module)
7. [JavaScript Layer](#7-javascript-layer)
8. [Test & Verification](#8-test--verification)
9. [Tối ưu Performance](#9-tối-ưu-performance)
10. [Background Mode (Optional)](#10-background-mode-optional)
11. [Troubleshooting](#11-troubleshooting)
12. [Phụ lục: Toàn bộ source code](#12-phụ-lục-toàn-bộ-source-code)

---

## 1. Tổng Quan & Kiến Trúc

### 1.1. Pipeline tổng quan

OpenWakeWord chạy 3 model ONNX nối tiếp nhau để detect wake word:

```
Microphone (16kHz mono PCM, frame 80ms = 1280 samples)
        │
        ▼
┌─────────────────────────────────────────┐
│  Stage 1: Mel Spectrogram Model         │
│  Input:  audio float[1280]              │
│  Output: mel features [1, 1, ~5, 32]    │
│  Normalize: (x / 10) + 2                │
└─────────────────────────────────────────┘
        │
        ▼ (accumulate 76 frames)
┌─────────────────────────────────────────┐
│  Stage 2: Embedding Model               │
│  Input:  mel window [1, 76, 32, 1]      │
│  Output: embedding [1, 1, 1, 96]        │
└─────────────────────────────────────────┘
        │
        ▼ (accumulate 16 embeddings)
┌─────────────────────────────────────────┐
│  Stage 3: Wake Word Classifier          │
│  Input:  embedding window [1, 16, 96]   │
│  Output: score [1, 1] in range 0-1      │
└─────────────────────────────────────────┘
        │
        ▼
   if score > 0.5 → Emit event to JS
```

### 1.2. Kiến trúc tích hợp React Native

```
┌─────────────────────────────────────────┐
│   React Native (JavaScript Layer)       │
│   - WakeWordService.js                  │
│   - NativeEventEmitter listener         │
└────────────────┬────────────────────────┘
                 │ React Native Bridge
┌────────────────▼────────────────────────┐
│   Native Module Layer (Java)            │
│   - WakeWordModule.java (RN bridge)     │
│   - WakeWordPackage.java                │
└────────────────┬────────────────────────┘
                 │
┌────────────────▼────────────────────────┐
│   Engine Layer (Java)                   │
│   - AudioCapture.java                   │
│   - WakeWordEngine.java                 │
└────────────────┬────────────────────────┘
                 │
┌────────────────▼────────────────────────┐
│   Native Libraries                      │
│   - AudioRecord (Android API)           │
│   - ONNX Runtime Android                │
└─────────────────────────────────────────┘
```

### 1.3. Tại sao chọn architecture này?

- **Tách AudioCapture và WakeWordEngine**: Dễ test, dễ swap implementation. AudioCapture chỉ làm 1 việc là capture audio và push frame ra callback.
- **Toàn bộ inference ở native layer**: KHÔNG bao giờ stream raw audio qua RN bridge — sẽ giết performance và pin.
- **Inference chạy trên thread riêng**: Không block UI thread, không block audio capture thread.
- **JS chỉ nhận event "detected"**: Trigger speech recognition sau khi wake word fire.

---

## 2. Yêu Cầu & Chuẩn Bị

### 2.1. Phiên bản

| Component | Version yêu cầu |
|-----------|-----------------|
| React Native | ≥ 0.70 (CLI, không Expo) |
| Android minSdkVersion | ≥ 24 (Android 7.0) |
| Android targetSdkVersion | ≥ 33 |
| ONNX Runtime Android | 1.17.0+ |
| Java | 11+ |
| Gradle | 7.5+ |

### 2.2. Permissions cần thiết

- `RECORD_AUDIO` — bắt buộc
- `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_MICROPHONE` — chỉ nếu cần background

### 2.3. Test devices

- **Khuyến nghị: Test trên thiết bị thật**
- Emulator có thể test nhưng phải config: AVD → Microphone → "Virtual microphone uses host audio input"
- Một số emulator không bao giờ record được — đừng mất công debug

---

## 3. Setup Project

### 3.1. Tạo project React Native mới

```bash
npx react-native@latest init JarvisApp
cd JarvisApp
```

### 3.2. Cài đặt dependency Android

Mở `android/app/build.gradle`, thêm vào block `dependencies`:

```gradle
dependencies {
    // ... existing dependencies

    // ONNX Runtime cho Android
    implementation 'com.microsoft.onnxruntime:onnxruntime-android:1.17.0'
}
```

### 3.3. Thêm permissions vào AndroidManifest

Mở `android/app/src/main/AndroidManifest.xml`, thêm vào trong tag `<manifest>`:

```xml
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <!-- BẮT BUỘC -->
    <uses-permission android:name="android.permission.RECORD_AUDIO" />

    <!-- CHỈ THÊM nếu cần background mode -->
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_MICROPHONE" />

    <application ...>
        <!-- ... -->
    </application>
</manifest>
```

### 3.4. Cấu trúc thư mục

Tạo các thư mục sau:

```
android/app/src/main/
├── assets/
│   └── models/                      ← models sẽ được đặt ở đây
│       ├── melspectrogram.onnx
│       ├── embedding_model.onnx
│       └── hey_jarvis_v0.1.onnx
└── java/com/jarvisapp/wakeword/    ← package mới
    ├── AudioCapture.java
    ├── WakeWordEngine.java
    ├── WakeWordModule.java
    └── WakeWordPackage.java
```

> ⚠️ Đổi `com.jarvisapp` thành package name thực của project bạn.

---

## 4. Download & Cài đặt Models

### 4.1. Download models

Có 2 cách:

**Cách 1: Tải qua Python (khuyến nghị, đảm bảo đúng phiên bản)**

```bash
pip install openwakeword
python -c "import openwakeword; openwakeword.utils.download_models()"

# Models sẽ được tải về:
# ~/.cache/openwakeword/resources/models/
#   ├── melspectrogram.onnx
#   ├── embedding_model.onnx
#   └── hey_jarvis_v0.1.onnx
```

**Cách 2: Tải trực tiếp từ GitHub release**

Vào https://github.com/dscottboggs/openwakeword/releases, tải file zip chứa models, giải nén.

### 4.2. Copy vào project

```bash
# Trên macOS/Linux
mkdir -p android/app/src/main/assets/models
cp ~/.cache/openwakeword/resources/models/melspectrogram.onnx android/app/src/main/assets/models/
cp ~/.cache/openwakeword/resources/models/embedding_model.onnx android/app/src/main/assets/models/
cp ~/.cache/openwakeword/resources/models/hey_jarvis_v0.1.onnx android/app/src/main/assets/models/
```

### 4.3. Verify models đã vào APK

Sau khi build APK, verify:

```bash
cd android
./gradlew assembleDebug

# Check models có trong APK
unzip -l app/build/outputs/apk/debug/app-debug.apk | grep models/

# Phải thấy 3 file .onnx
```

### 4.4. Verify input/output names của models

Đây là bước **CỰC KỲ QUAN TRỌNG** vì input/output names có thể khác nhau giữa các phiên bản model. Chạy script Python sau để in ra:

```python
# verify_models.py
import onnx

for model_path in [
    "melspectrogram.onnx",
    "embedding_model.onnx",
    "hey_jarvis_v0.1.onnx"
]:
    print(f"\n=== {model_path} ===")
    model = onnx.load(model_path)
    print("Inputs:")
    for input in model.graph.input:
        shape = [d.dim_value for d in input.type.tensor_type.shape.dim]
        print(f"  - {input.name}: {shape}")
    print("Outputs:")
    for output in model.graph.output:
        shape = [d.dim_value for d in output.type.tensor_type.shape.dim]
        print(f"  - {output.name}: {shape}")
```

Output mẫu:

```
=== melspectrogram.onnx ===
Inputs:
  - input: [1, -1]              ← input name của bạn có thể khác
Outputs:
  - output: [1, 1, -1, 32]

=== embedding_model.onnx ===
Inputs:
  - input_1: [1, 76, 32, 1]
Outputs:
  - output_1: [1, 1, 1, 96]

=== hey_jarvis_v0.1.onnx ===
Inputs:
  - onnx::Flatten_0: [1, 16, 96]
Outputs:
  - output: [1, 1]
```

> 💡 **Code bên dưới dùng `getInputNames().iterator().next()` để lấy tên động → không cần lo lệch tên.** Tuy nhiên vẫn nên verify để biết shape đúng.

---

## 5. Implementation Java

### 5.1. AudioCapture.java

File: `android/app/src/main/java/com/jarvisapp/wakeword/AudioCapture.java`

**Trách nhiệm:** Capture audio từ microphone, đẩy từng frame 80ms ra callback.

```java
package com.jarvisapp.wakeword;

import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Log;

public class AudioCapture {
    private static final String TAG = "WakeWord";

    public static final int SAMPLE_RATE = 16000;
    public static final int FRAME_SIZE = 1280;  // 80ms @ 16kHz
    private static final int CHANNEL_CONFIG = AudioFormat.CHANNEL_IN_MONO;
    private static final int AUDIO_FORMAT = AudioFormat.ENCODING_PCM_16BIT;

    public interface AudioFrameListener {
        void onAudioFrame(short[] frame);
    }

    private AudioRecord audioRecord;
    private Thread captureThread;
    private volatile boolean isRecording = false;
    private final AudioFrameListener listener;

    public AudioCapture(AudioFrameListener listener) {
        this.listener = listener;
    }

    public void start() throws IllegalStateException, SecurityException {
        int minBufferSize = AudioRecord.getMinBufferSize(
                SAMPLE_RATE, CHANNEL_CONFIG, AUDIO_FORMAT);

        if (minBufferSize == AudioRecord.ERROR ||
            minBufferSize == AudioRecord.ERROR_BAD_VALUE) {
            throw new IllegalStateException(
                "Invalid audio parameters for AudioRecord");
        }

        // Buffer lớn hơn min để tránh underrun
        int bufferSize = Math.max(minBufferSize, FRAME_SIZE * 4);

        audioRecord = new AudioRecord(
                MediaRecorder.AudioSource.MIC,
                SAMPLE_RATE,
                CHANNEL_CONFIG,
                AUDIO_FORMAT,
                bufferSize);

        if (audioRecord.getState() != AudioRecord.STATE_INITIALIZED) {
            audioRecord.release();
            audioRecord = null;
            throw new IllegalStateException("AudioRecord init failed. Check permission.");
        }

        Log.d(TAG, "AudioRecord initialized. Sample rate: " +
              audioRecord.getSampleRate() + ", buffer size: " + bufferSize);

        audioRecord.startRecording();

        if (audioRecord.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
            audioRecord.release();
            audioRecord = null;
            throw new IllegalStateException("AudioRecord failed to start recording");
        }

        isRecording = true;
        captureThread = new Thread(this::captureLoop, "AudioCaptureThread");
        captureThread.setPriority(Thread.MAX_PRIORITY);
        captureThread.start();

        Log.d(TAG, "AudioCapture started");
    }

    private void captureLoop() {
        short[] buffer = new short[FRAME_SIZE];
        int frameCount = 0;

        while (isRecording) {
            int read = audioRecord.read(buffer, 0, FRAME_SIZE);

            if (read == FRAME_SIZE) {
                frameCount++;

                // Log RMS mỗi 2s để debug
                if (frameCount % 25 == 0) {
                    double sum = 0;
                    int maxVal = 0;
                    for (short s : buffer) {
                        sum += (double)(s) * s;
                        int abs = Math.abs((int) s);
                        if (abs > maxVal) maxVal = abs;
                    }
                    double rms = Math.sqrt(sum / FRAME_SIZE);
                    Log.d(TAG, String.format(
                        "Audio frame %d: RMS=%.1f, MAX=%d", frameCount, rms, maxVal));
                }

                // Copy buffer trước khi truyền ra (để tránh race condition)
                short[] copy = new short[FRAME_SIZE];
                System.arraycopy(buffer, 0, copy, 0, FRAME_SIZE);

                if (listener != null) {
                    listener.onAudioFrame(copy);
                }
            } else if (read < 0) {
                Log.e(TAG, "AudioRecord read error: " + read);
                break;
            } else {
                Log.w(TAG, "AudioRecord read returned " + read +
                      " instead of " + FRAME_SIZE);
            }
        }

        Log.d(TAG, "AudioCapture loop ended. Total frames: " + frameCount);
    }

    public void stop() {
        isRecording = false;

        if (captureThread != null) {
            try {
                captureThread.join(1000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            captureThread = null;
        }

        if (audioRecord != null) {
            try {
                if (audioRecord.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    audioRecord.stop();
                }
                audioRecord.release();
            } catch (IllegalStateException e) {
                Log.w(TAG, "Error stopping AudioRecord: " + e.getMessage());
            }
            audioRecord = null;
        }

        Log.d(TAG, "AudioCapture stopped");
    }
}
```

**Điểm cần chú ý:**

1. **Copy buffer trước khi truyền ra callback** — `short[] copy = new short[FRAME_SIZE]; System.arraycopy(...)`. Nếu không, listener có thể đang xử lý frame cũ thì frame mới đã ghi đè lên buffer.

2. **`(double)(s) * s`** — cast về double TRƯỚC khi nhân để tránh int overflow ở edge case. `short * short` trong Java tự promote thành int nên không overflow, nhưng explicit cast cho rõ ràng.

3. **`Thread.MAX_PRIORITY`** — audio capture cần priority cao để tránh drop frame.

4. **`volatile boolean isRecording`** — phải dùng `volatile` vì stop() được gọi từ thread khác với captureLoop().

### 5.2. WakeWordEngine.java

File: `android/app/src/main/java/com/jarvisapp/wakeword/WakeWordEngine.java`

**Trách nhiệm:** Chạy 3-stage pipeline ONNX, emit detection.

```java
package com.jarvisapp.wakeword;

import android.content.Context;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.FloatBuffer;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.Deque;
import java.util.HashMap;
import java.util.Map;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtException;
import ai.onnxruntime.OrtSession;

public class WakeWordEngine {
    private static final String TAG = "WakeWord";

    // Pipeline constants
    private static final int MEL_BINS = 32;
    private static final int MEL_WINDOW_SIZE = 76;     // mel frames cho 1 embedding
    private static final int EMBEDDING_DIM = 96;
    private static final int EMBEDDING_WINDOW_SIZE = 16; // embeddings cho 1 score
    private static final float DETECTION_THRESHOLD = 0.5f;
    private static final long DETECTION_COOLDOWN_MS = 2000;

    // Model file paths trong assets
    private static final String MEL_MODEL = "models/melspectrogram.onnx";
    private static final String EMB_MODEL = "models/embedding_model.onnx";
    private static final String WAKE_MODEL = "models/hey_jarvis_v0.1.onnx";

    public interface DetectionListener {
        void onWakeWordDetected(float score);
    }

    private final Context context;
    private final DetectionListener listener;

    private OrtEnvironment ortEnv;
    private OrtSession melSession;
    private OrtSession embeddingSession;
    private OrtSession wakeWordSession;

    // Cached input/output names (lấy động khi load model)
    private String melInputName, melOutputName;
    private String embInputName, embOutputName;
    private String wakeInputName, wakeOutputName;

    // Sliding buffers
    private final Deque<float[]> melBuffer = new ArrayDeque<>();
    private final Deque<float[]> embeddingBuffer = new ArrayDeque<>();

    private long lastDetectionTime = 0;
    private float maxScoreSeen = 0;  // for debug

    public WakeWordEngine(Context context, DetectionListener listener) {
        this.context = context.getApplicationContext();
        this.listener = listener;
    }

    public void initialize() throws OrtException, IOException {
        Log.d(TAG, "Initializing WakeWordEngine...");
        ortEnv = OrtEnvironment.getEnvironment();

        OrtSession.SessionOptions options = new OrtSession.SessionOptions();
        options.setIntraOpNumThreads(1);
        options.setOptimizationLevel(
                OrtSession.SessionOptions.OptLevel.ALL_OPT);

        melSession = loadModel(MEL_MODEL, options);
        embeddingSession = loadModel(EMB_MODEL, options);
        wakeWordSession = loadModel(WAKE_MODEL, options);

        // Cache input/output names
        melInputName = melSession.getInputNames().iterator().next();
        melOutputName = melSession.getOutputNames().iterator().next();
        embInputName = embeddingSession.getInputNames().iterator().next();
        embOutputName = embeddingSession.getOutputNames().iterator().next();
        wakeInputName = wakeWordSession.getInputNames().iterator().next();
        wakeOutputName = wakeWordSession.getOutputNames().iterator().next();

        Log.d(TAG, "Model names cached:");
        Log.d(TAG, "  Mel: " + melInputName + " -> " + melOutputName);
        Log.d(TAG, "  Emb: " + embInputName + " -> " + embOutputName);
        Log.d(TAG, "  Wake: " + wakeInputName + " -> " + wakeOutputName);
        Log.d(TAG, "WakeWordEngine initialized");
    }

    private OrtSession loadModel(String assetPath, OrtSession.SessionOptions options)
            throws IOException, OrtException {
        Log.d(TAG, "Loading model: " + assetPath);
        byte[] modelBytes = readAsset(assetPath);
        Log.d(TAG, "Model bytes: " + modelBytes.length);
        return ortEnv.createSession(modelBytes, options);
    }

    private byte[] readAsset(String path) throws IOException {
        try (InputStream is = context.getAssets().open(path);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            int n;
            while ((n = is.read(buf)) > 0) out.write(buf, 0, n);
            return out.toByteArray();
        }
    }

    /**
     * Process 1 audio frame (1280 samples = 80ms @ 16kHz).
     * Pipeline: audio → mel → embedding → wake word score.
     * Method này chạy trên thread của AudioCapture nên cần synchronized
     * nếu muốn đảm bảo không có race với release().
     */
    public synchronized void processAudioFrame(short[] audioFrame) {
        if (melSession == null) return;  // engine đã release

        try {
            // Convert Int16 PCM → Float32 [-1, 1]
            float[] floatAudio = new float[audioFrame.length];
            for (int i = 0; i < audioFrame.length; i++) {
                floatAudio[i] = audioFrame[i] / 32768.0f;
            }

            // Stage 1: Audio → Mel
            float[][] melFrames = runMelModel(floatAudio);
            for (float[] frame : melFrames) {
                melBuffer.addLast(frame);
            }
            // Trim buffer
            while (melBuffer.size() > MEL_WINDOW_SIZE * 2) {
                melBuffer.removeFirst();
            }

            // Stage 2: Mel window → Embedding
            if (melBuffer.size() >= MEL_WINDOW_SIZE) {
                float[][] melWindow = lastN(melBuffer, MEL_WINDOW_SIZE);
                float[] embedding = runEmbeddingModel(melWindow);
                embeddingBuffer.addLast(embedding);

                while (embeddingBuffer.size() > EMBEDDING_WINDOW_SIZE * 2) {
                    embeddingBuffer.removeFirst();
                }

                // Stage 3: Embedding window → Score
                if (embeddingBuffer.size() >= EMBEDDING_WINDOW_SIZE) {
                    float[][] embWindow = lastN(embeddingBuffer, EMBEDDING_WINDOW_SIZE);
                    float score = runWakeWordModel(embWindow);

                    if (score > maxScoreSeen) {
                        maxScoreSeen = score;
                        Log.d(TAG, String.format("New peak score: %.4f", score));
                    }

                    long now = System.currentTimeMillis();
                    if (score >= DETECTION_THRESHOLD &&
                        (now - lastDetectionTime) > DETECTION_COOLDOWN_MS) {
                        lastDetectionTime = now;
                        Log.w(TAG, String.format("WAKE WORD DETECTED! score=%.4f", score));
                        if (listener != null) {
                            listener.onWakeWordDetected(score);
                        }
                    }
                }
            }
        } catch (Exception e) {
            Log.e(TAG, "Error in processAudioFrame: " + e.getMessage(), e);
        }
    }

    /**
     * Stage 1: Audio float[1280] → Mel frames [N x 32]
     * Output shape của model: [1, 1, N, 32] với N ≈ 5
     * NORMALIZE: (x / 10) + 2 — bắt buộc theo OpenWakeWord spec.
     */
    private float[][] runMelModel(float[] audio) throws OrtException {
        long[] shape = {1, audio.length};
        OnnxTensor tensor = OnnxTensor.createTensor(
                ortEnv, FloatBuffer.wrap(audio), shape);

        Map<String, OnnxTensor> inputs = Collections.singletonMap(melInputName, tensor);

        try (OrtSession.Result result = melSession.run(inputs)) {
            float[][][][] data = (float[][][][]) result.get(melOutputName).get().getValue();
            int numFrames = data[0][0].length;

            float[][] frames = new float[numFrames][MEL_BINS];
            for (int i = 0; i < numFrames; i++) {
                for (int j = 0; j < MEL_BINS; j++) {
                    // NORMALIZE: (x / 10) + 2
                    frames[i][j] = (data[0][0][i][j] / 10.0f) + 2.0f;
                }
            }
            return frames;
        } finally {
            tensor.close();
        }
    }

    /**
     * Stage 2: Mel window [76 x 32] → Embedding [96]
     * Input shape: [1, 76, 32, 1]
     * Output shape: [1, 1, 1, 96]
     */
    private float[] runEmbeddingModel(float[][] melWindow) throws OrtException {
        // Flatten thành buffer 1D
        float[] flat = new float[MEL_WINDOW_SIZE * MEL_BINS];
        for (int i = 0; i < MEL_WINDOW_SIZE; i++) {
            for (int j = 0; j < MEL_BINS; j++) {
                flat[i * MEL_BINS + j] = melWindow[i][j];
            }
        }

        long[] shape = {1, MEL_WINDOW_SIZE, MEL_BINS, 1};
        OnnxTensor tensor = OnnxTensor.createTensor(
                ortEnv, FloatBuffer.wrap(flat), shape);

        Map<String, OnnxTensor> inputs = Collections.singletonMap(embInputName, tensor);

        try (OrtSession.Result result = embeddingSession.run(inputs)) {
            float[][][][] data = (float[][][][]) result.get(embOutputName).get().getValue();
            // Shape [1, 1, 1, 96]
            float[] embedding = new float[EMBEDDING_DIM];
            System.arraycopy(data[0][0][0], 0, embedding, 0, EMBEDDING_DIM);
            return embedding;
        } finally {
            tensor.close();
        }
    }

    /**
     * Stage 3: Embedding window [16 x 96] → Score
     * Input shape: [1, 16, 96]
     * Output shape: [1, 1]
     */
    private float runWakeWordModel(float[][] embeddings) throws OrtException {
        float[] flat = new float[EMBEDDING_WINDOW_SIZE * EMBEDDING_DIM];
        for (int i = 0; i < EMBEDDING_WINDOW_SIZE; i++) {
            for (int j = 0; j < EMBEDDING_DIM; j++) {
                flat[i * EMBEDDING_DIM + j] = embeddings[i][j];
            }
        }

        long[] shape = {1, EMBEDDING_WINDOW_SIZE, EMBEDDING_DIM};
        OnnxTensor tensor = OnnxTensor.createTensor(
                ortEnv, FloatBuffer.wrap(flat), shape);

        Map<String, OnnxTensor> inputs = Collections.singletonMap(wakeInputName, tensor);

        try (OrtSession.Result result = wakeWordSession.run(inputs)) {
            float[][] data = (float[][]) result.get(wakeOutputName).get().getValue();
            return data[0][0];
        } finally {
            tensor.close();
        }
    }

    /**
     * Lấy N phần tử cuối từ Deque, copy ra array để chỉ cần đọc.
     */
    private float[][] lastN(Deque<float[]> deque, int n) {
        float[][] result = new float[n][];
        int size = deque.size();
        int skip = size - n;
        int idx = 0;
        int i = 0;
        for (float[] item : deque) {
            if (i++ < skip) continue;
            result[idx++] = item;
            if (idx == n) break;
        }
        return result;
    }

    public synchronized void release() {
        Log.d(TAG, "Releasing WakeWordEngine...");
        try {
            if (melSession != null) { melSession.close(); melSession = null; }
            if (embeddingSession != null) { embeddingSession.close(); embeddingSession = null; }
            if (wakeWordSession != null) { wakeWordSession.close(); wakeWordSession = null; }
        } catch (OrtException e) {
            Log.e(TAG, "Error closing sessions", e);
        }
        melBuffer.clear();
        embeddingBuffer.clear();
        Log.d(TAG, "WakeWordEngine released");
    }
}
```

**Điểm cần chú ý:**

1. **`getInputNames().iterator().next()`** — luôn lấy tên động, không hardcode. Đây là cause #1 gây fail trong production.

2. **Mel normalize `(x/10)+2`** — TUYỆT ĐỐI không quên. Đây là cause #2.

3. **`32768.0f` (có suffix `f`)** — float literal. Nếu viết `32768.0` thì là double, sẽ có warning narrowing.

4. **`try-with-resources cho OrtSession.Result`** — auto close, tránh memory leak. Tensor input phải close thủ công ở finally.

5. **`synchronized` trên `processAudioFrame()` và `release()`** — tránh race khi user gọi stop() trong khi audio frame đang được process.

6. **`ArrayDeque` cho buffer** — O(1) cho add/remove ở 2 đầu. Nếu dùng ArrayList sẽ chậm.

7. **Cast `(float[][][][])`** — output shape của mel model là 4D, embedding model cũng 4D, wake model 2D. Sai shape cast sẽ ClassCastException.

### 5.3. WakeWordModule.java

File: `android/app/src/main/java/com/jarvisapp/wakeword/WakeWordModule.java`

**Trách nhiệm:** RN bridge — expose start/stop methods, emit detection events.

```java
package com.jarvisapp.wakeword;

import android.util.Log;

import androidx.annotation.NonNull;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.modules.core.DeviceEventManagerModule;

public class WakeWordModule extends ReactContextBaseJavaModule {
    private static final String TAG = "WakeWord";
    private static final String MODULE_NAME = "WakeWordModule";
    private static final String EVENT_NAME = "onWakeWordDetected";

    private final ReactApplicationContext reactContext;
    private AudioCapture audioCapture;
    private WakeWordEngine engine;
    private boolean isRunning = false;

    public WakeWordModule(ReactApplicationContext context) {
        super(context);
        this.reactContext = context;
    }

    @NonNull
    @Override
    public String getName() {
        return MODULE_NAME;
    }

    @ReactMethod
    public void start(Promise promise) {
        if (isRunning) {
            promise.resolve(true);
            return;
        }

        try {
            // Khởi tạo engine
            engine = new WakeWordEngine(reactContext, score -> {
                emitDetectionEvent(score);
            });
            engine.initialize();

            // Khởi tạo audio capture
            audioCapture = new AudioCapture(frame -> {
                if (engine != null) {
                    engine.processAudioFrame(frame);
                }
            });
            audioCapture.start();

            isRunning = true;
            Log.d(TAG, "WakeWordModule started successfully");
            promise.resolve(true);
        } catch (Exception e) {
            Log.e(TAG, "Failed to start WakeWordModule", e);
            cleanup();
            promise.reject("WAKEWORD_START_ERROR", e.getMessage(), e);
        }
    }

    @ReactMethod
    public void stop(Promise promise) {
        try {
            cleanup();
            promise.resolve(true);
        } catch (Exception e) {
            Log.e(TAG, "Error stopping WakeWordModule", e);
            promise.reject("WAKEWORD_STOP_ERROR", e.getMessage(), e);
        }
    }

    @ReactMethod
    public void isActive(Promise promise) {
        promise.resolve(isRunning);
    }

    private void cleanup() {
        Log.d(TAG, "Cleaning up WakeWordModule");
        isRunning = false;

        if (audioCapture != null) {
            try { audioCapture.stop(); } catch (Exception e) {
                Log.w(TAG, "Error stopping audio: " + e.getMessage());
            }
            audioCapture = null;
        }

        if (engine != null) {
            try { engine.release(); } catch (Exception e) {
                Log.w(TAG, "Error releasing engine: " + e.getMessage());
            }
            engine = null;
        }
    }

    private void emitDetectionEvent(float score) {
        if (!reactContext.hasActiveCatalystInstance()) {
            Log.w(TAG, "No active catalyst, event lost");
            return;
        }

        WritableMap params = Arguments.createMap();
        params.putDouble("score", score);
        params.putDouble("timestamp", System.currentTimeMillis());

        reactContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                .emit(EVENT_NAME, params);

        Log.d(TAG, "Event emitted: " + EVENT_NAME + " score=" + score);
    }

    // BẮT BUỘC cho React Native >= 0.65 khi dùng NativeEventEmitter
    @ReactMethod
    public void addListener(String eventName) {
        // Required for RN built in Event Emitter
    }

    @ReactMethod
    public void removeListeners(Integer count) {
        // Required for RN built in Event Emitter
    }

    @Override
    public void onCatalystInstanceDestroy() {
        super.onCatalystInstanceDestroy();
        cleanup();
    }
}
```

**Điểm cần chú ý:**

1. **`addListener()` và `removeListeners()`** — BẮT BUỘC có cho RN ≥ 0.65. Thiếu sẽ có warning runtime và event không được handle.

2. **`hasActiveCatalystInstance()`** — check trước khi emit để tránh crash khi app đang shut down.

3. **`onCatalystInstanceDestroy()`** — cleanup khi RN context destroy (ví dụ reload).

4. **Promise pattern** — async, JS có thể `await` được.

### 5.4. WakeWordPackage.java

File: `android/app/src/main/java/com/jarvisapp/wakeword/WakeWordPackage.java`

```java
package com.jarvisapp.wakeword;

import androidx.annotation.NonNull;

import com.facebook.react.ReactPackage;
import com.facebook.react.bridge.NativeModule;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.uimanager.ViewManager;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public class WakeWordPackage implements ReactPackage {

    @NonNull
    @Override
    public List<NativeModule> createNativeModules(@NonNull ReactApplicationContext context) {
        List<NativeModule> modules = new ArrayList<>();
        modules.add(new WakeWordModule(context));
        return modules;
    }

    @NonNull
    @Override
    public List<ViewManager> createViewManagers(@NonNull ReactApplicationContext context) {
        return Collections.emptyList();
    }
}
```

---

## 6. Đăng Ký Native Module

Mở `android/app/src/main/java/com/jarvisapp/MainApplication.java`, thêm package vào list:

```java
package com.jarvisapp;

import android.app.Application;
import com.facebook.react.PackageList;
import com.facebook.react.ReactApplication;
import com.facebook.react.ReactNativeHost;
import com.facebook.react.ReactPackage;
// ... existing imports

import com.jarvisapp.wakeword.WakeWordPackage;  // ← THÊM IMPORT NÀY

import java.util.List;

public class MainApplication extends Application implements ReactApplication {

    private final ReactNativeHost mReactNativeHost = new DefaultReactNativeHost(this) {
        @Override
        public boolean getUseDeveloperSupport() {
            return BuildConfig.DEBUG;
        }

        @Override
        protected List<ReactPackage> getPackages() {
            List<ReactPackage> packages = new PackageList(this).getPackages();

            // ← THÊM DÒNG NÀY
            packages.add(new WakeWordPackage());

            return packages;
        }

        @Override
        protected String getJSMainModuleName() {
            return "index";
        }
    };

    // ... rest of MainApplication
}
```

> 💡 Nếu MainApplication là `.kt` (Kotlin), syntax tương tự nhưng dùng `packages.add(WakeWordPackage())`.

**Sau khi sửa, BẮT BUỘC rebuild app:**

```bash
cd android
./gradlew clean
cd ..
npx react-native run-android
```

Metro reload không đủ — phải rebuild để load native code mới.

---

## 7. JavaScript Layer

### 7.1. WakeWordService.js

Tạo file: `src/services/WakeWordService.js`

```javascript
import {
  NativeModules,
  NativeEventEmitter,
  PermissionsAndroid,
  Platform,
} from 'react-native';

const { WakeWordModule } = NativeModules;

if (!WakeWordModule) {
  console.error(
    '[WakeWord] Native module not found. Did you rebuild the app after adding the package?'
  );
}

const eventEmitter = new NativeEventEmitter(WakeWordModule);

class WakeWordService {
  constructor() {
    this.subscription = null;
    this.isRunning = false;
  }

  /**
   * Request microphone permission (Android only).
   * iOS sẽ tự động prompt khi AVAudioSession active.
   */
  async requestPermission() {
    if (Platform.OS !== 'android') return true;

    try {
      const granted = await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
        {
          title: 'Microphone Permission',
          message: 'App cần microphone để nghe wake word "Hey Jarvis".',
          buttonPositive: 'OK',
          buttonNegative: 'Cancel',
        }
      );
      return granted === PermissionsAndroid.RESULTS.GRANTED;
    } catch (e) {
      console.error('[WakeWord] Permission request failed', e);
      return false;
    }
  }

  /**
   * Bắt đầu listen wake word.
   * @param {function({score: number, timestamp: number})} onDetected
   */
  async start(onDetected) {
    if (this.isRunning) {
      console.warn('[WakeWord] Already running');
      return;
    }

    const hasPermission = await this.requestPermission();
    if (!hasPermission) {
      throw new Error('Microphone permission denied');
    }

    // Add listener TRƯỚC khi gọi native start, để không miss event đầu tiên
    this.subscription = eventEmitter.addListener('onWakeWordDetected', (event) => {
      console.log('[WakeWord] Detected!', event);
      if (typeof onDetected === 'function') {
        onDetected(event);
      }
    });

    try {
      await WakeWordModule.start();
      this.isRunning = true;
      console.log('[WakeWord] Started');
    } catch (e) {
      this.subscription?.remove();
      this.subscription = null;
      throw e;
    }
  }

  async stop() {
    if (!this.isRunning) return;

    this.subscription?.remove();
    this.subscription = null;

    try {
      await WakeWordModule.stop();
    } finally {
      this.isRunning = false;
      console.log('[WakeWord] Stopped');
    }
  }

  async isActive() {
    if (!WakeWordModule) return false;
    return WakeWordModule.isActive();
  }
}

export default new WakeWordService();
```

### 7.2. Sử dụng trong component

```javascript
import React, { useEffect, useState } from 'react';
import { View, Text, Button, StyleSheet } from 'react-native';
import WakeWordService from './services/WakeWordService';

export default function App() {
  const [status, setStatus] = useState('idle');
  const [lastDetection, setLastDetection] = useState(null);

  useEffect(() => {
    let mounted = true;

    const startListening = async () => {
      try {
        await WakeWordService.start((event) => {
          if (!mounted) return;
          setLastDetection(event);
          // Trigger speech recognition ở đây
          handleWakeWord(event);
        });
        if (mounted) setStatus('listening');
      } catch (e) {
        console.error('Failed to start wake word', e);
        if (mounted) setStatus('error: ' + e.message);
      }
    };

    startListening();

    return () => {
      mounted = false;
      WakeWordService.stop();
    };
  }, []);

  const handleWakeWord = (event) => {
    console.log(`Wake word fired with score ${event.score.toFixed(3)}`);
    // TODO: bắt đầu speech-to-text
  };

  return (
    <View style={styles.container}>
      <Text style={styles.title}>Jarvis Wake Word Demo</Text>
      <Text>Status: {status}</Text>
      {lastDetection && (
        <Text>
          Last detection: score={lastDetection.score.toFixed(3)} at{' '}
          {new Date(lastDetection.timestamp).toLocaleTimeString()}
        </Text>
      )}
      <Button
        title="Stop"
        onPress={() => {
          WakeWordService.stop();
          setStatus('stopped');
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 20 },
  title: { fontSize: 24, fontWeight: 'bold', marginBottom: 20 },
});
```

---

## 8. Test & Verification

### 8.1. Build và chạy lần đầu

```bash
# Clean build (lần đầu hoặc sau khi sửa native code)
cd android && ./gradlew clean && cd ..

# Run on Android device (cắm USB, enable USB debugging)
npx react-native run-android

# Theo dõi logs
adb logcat -s WakeWord:* ReactNative:* ReactNativeJS:*
```

### 8.2. Test scenarios

Chạy lần lượt từng scenario, mỗi cái PASS mới sang cái tiếp theo.

#### Test 1: Module loaded

**Action:** App mở, không crash.

**Expected logs:**
```
WakeWord: Initializing WakeWordEngine...
WakeWord: Loading model: models/melspectrogram.onnx
WakeWord: Model bytes: 247923
WakeWord: Loading model: models/embedding_model.onnx
WakeWord: Model bytes: 1547283
WakeWord: Loading model: models/hey_jarvis_v0.1.onnx
WakeWord: Model bytes: 153672
WakeWord: Model names cached:
WakeWord:   Mel: input -> output
WakeWord:   Emb: input_1 -> output_1
WakeWord:   Wake: onnx::Flatten_0 -> output
WakeWord: WakeWordEngine initialized
WakeWord: AudioRecord initialized. Sample rate: 16000, buffer size: 5120
WakeWord: AudioCapture started
WakeWord: WakeWordModule started successfully
```

**Nếu fail:**
- Không có log nào → check `WakeWordPackage` đã add vào `MainApplication.java`
- Crash "Model not found" → check models có trong APK chưa (Section 4.3)
- Crash permission → user chưa grant permission

#### Test 2: Audio flow

**Action:** Im lặng 5s, sau đó nói "a a a a a" liên tục 5s.

**Expected logs:**
```
WakeWord: Audio frame 25: RMS=80.5, MAX=300         ← silence
WakeWord: Audio frame 50: RMS=82.1, MAX=350         ← silence
WakeWord: Audio frame 75: RMS=2845.3, MAX=12000     ← speaking
WakeWord: Audio frame 100: RMS=3120.5, MAX=14500    ← speaking
```

RMS phải tăng GẤP ÍT NHẤT 5-10 LẦN khi nói.

**Nếu fail:**
- RMS = 0 luôn → permission không grant, hoặc emulator không có mic
- RMS không thay đổi → mic hardware lỗi hoặc app khác đang chiếm

#### Test 3: End-to-end detection

**Action:** Nói "Hey Jarvis" rõ ràng 10 lần, mỗi lần cách 3s. Cách mic 30cm. Phòng yên tĩnh.

**Expected logs:**
```
WakeWord: New peak score: 0.8423
WakeWord: WAKE WORD DETECTED! score=0.8423
WakeWord: Event emitted: onWakeWordDetected score=0.8423
```

Phải detect được ít nhất 7/10 lần.

**Nếu fail:**
- Không bao giờ thấy "DETECTED" → bật log score để debug:

  Sửa tạm trong `WakeWordEngine.java`:
  ```java
  // Trong runWakeWordModel, sau khi tính score:
  Log.d(TAG, String.format("Score: %.4f", score));
  ```

  Sau đó nói "hey jarvis", xem peak score là bao nhiêu:
  - Peak < 0.3 → pipeline có bug → audit lại theo file `OpenWakeWord_Android_Audit.md`
  - Peak 0.3-0.5 → giảm threshold xuống 0.4 hoặc cải thiện audio
  - Peak ≥ 0.5 → threshold OK rồi nhưng cooldown đang block → xem `DETECTION_COOLDOWN_MS`

#### Test 4: JS event delivery

**Action:** Nói "hey jarvis", check console.

**Expected:**
```
[WakeWord] Detected! { score: 0.84, timestamp: 1746000000000 }
```

**Nếu fail:**
- Native log có "DETECTED" nhưng JS không nhận event:
  - Check `addListener('onWakeWordDetected', ...)` có gọi đúng tên không
  - Check `addListener` và `removeListeners` đã có trong `WakeWordModule.java`
  - Check `NativeEventEmitter(WakeWordModule)` không phải `DeviceEventEmitter`

### 8.3. Lệnh adb hữu ích

```bash
# Filter chỉ log WakeWord
adb logcat -s WakeWord:*

# Save log để analyze
adb logcat -s WakeWord:* > wakeword_test.log

# Clear log trước khi test
adb logcat -c

# Check microphone permission
adb shell dumpsys package com.jarvisapp | grep RECORD_AUDIO

# Verify models trong APK
unzip -l android/app/build/outputs/apk/debug/app-debug.apk | grep models/
```

---

## 9. Tối Ưu Performance

### 9.1. Battery & CPU

Implementation hiện tại đã có những tối ưu cơ bản:

| Tối ưu | Vị trí | Tiết kiệm |
|--------|--------|-----------|
| `setIntraOpNumThreads(1)` | WakeWordEngine | ~30% CPU |
| Frame size 80ms | AudioCapture | Match model spec |
| Sample rate 16kHz mono | AudioCapture | Tránh resample không cần |
| `ArrayDeque` thay vì List | WakeWordEngine | O(1) insert/remove |
| `synchronized` thay vì lock object | WakeWordEngine | Đơn giản, đủ dùng |

### 9.2. Tối ưu thêm: Voice Activity Detection (VAD)

Nếu muốn giảm CPU thêm 70-80% khi yên tĩnh, thêm VAD step trước khi chạy mel:

```java
// Trong processAudioFrame, trước khi run mel model:
double rms = calculateRms(audioFrame);
if (rms < SILENCE_THRESHOLD) {  // ví dụ 200
    // Skip inference khi quá yên tĩnh
    silenceFrameCount++;
    if (silenceFrameCount > 50) {  // 4s im lặng → reset buffer
        melBuffer.clear();
        embeddingBuffer.clear();
    }
    return;
}
silenceFrameCount = 0;
// ... rest of pipeline
```

**Trade-off:** wake word ngay đầu im lặng dài có thể bị miss (vì buffer mới reset).

### 9.3. Sử dụng GPU/NNAPI (nâng cao)

ONNX Runtime support NNAPI execution provider trên Android, có thể nhanh hơn 2-3x:

```java
OrtSession.SessionOptions options = new OrtSession.SessionOptions();
options.setIntraOpNumThreads(1);
options.addNnapi();  // ← thêm dòng này
```

> ⚠️ NNAPI không hỗ trợ tất cả ops. Test kỹ trước khi deploy. Một số device sẽ fallback CPU.

---

## 10. Background Mode (Optional)

> ⚠️ Phần này phức tạp và có nhiều caveat. Chỉ làm nếu thực sự cần.

### 10.1. Foreground Service

Để chạy khi app ở background, phải dùng Foreground Service với notification.

#### 10.1.1. Tạo WakeWordForegroundService.java

```java
package com.jarvisapp.wakeword;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

public class WakeWordForegroundService extends Service {
    private static final String TAG = "WakeWord";
    private static final int NOTIFICATION_ID = 1001;
    private static final String CHANNEL_ID = "wakeword_channel";

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Notification notification = buildNotification();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }

        Log.d(TAG, "Foreground service started");
        return START_STICKY;
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;

        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Wake Word Detection",
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Jarvis is listening for wake word");

        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.createNotificationChannel(channel);
    }

    private Notification buildNotification() {
        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle("Jarvis Active")
                .setContentText("Listening for \"Hey Jarvis\"")
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setOngoing(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .build();
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        Log.d(TAG, "Foreground service destroyed");
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
```

#### 10.1.2. Đăng ký service trong AndroidManifest

```xml
<service
    android:name=".wakeword.WakeWordForegroundService"
    android:foregroundServiceType="microphone"
    android:exported="false" />
```

#### 10.1.3. Start service từ WakeWordModule

```java
// Trong WakeWordModule.start(), trước khi tạo audioCapture:
Intent serviceIntent = new Intent(reactContext, WakeWordForegroundService.class);
if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
    reactContext.startForegroundService(serviceIntent);
} else {
    reactContext.startService(serviceIntent);
}
```

### 10.2. Lưu ý quan trọng

- **Notification BẮT BUỘC** — không thể ẩn được. User luôn thấy "Jarvis Active".
- **Battery drain** — Android sẽ giới hạn nếu app dùng nhiều CPU background.
- **Doze mode** — sau khi màn hình tắt 1 thời gian, system có thể throttle.
- **Android 14+** — yêu cầu khai báo `foregroundServiceType="microphone"` và permission `FOREGROUND_SERVICE_MICROPHONE`.

---

## 11. Troubleshooting

Bảng tra cứu lỗi nhanh:

| Triệu chứng | Nguyên nhân | Fix |
|-------------|-------------|-----|
| `WakeWordModule is null` ở JS | Package chưa register | Add `WakeWordPackage` vào `MainApplication.java`, rebuild |
| Crash "Failed to load model" | Models không có trong APK | `unzip -l app.apk \| grep models/` để verify |
| RMS = 0 dù grant permission | Emulator không có mic | Test trên device thật |
| Score luôn ~0.001 | Embedding garbage do mel sai | Verify normalize `(x/10)+2` đã apply |
| Score luôn = 0.5 | Output parsing sai | Log shape output, verify cast `(float[][])` đúng |
| Detect quá nhiều (false positive) | Threshold quá thấp | Tăng `DETECTION_THRESHOLD` lên 0.6-0.7 |
| Detect ít (false negative) | Audio quality kém hoặc threshold cao | Test audio quality trước, sau đó giảm threshold |
| JS không nhận event | `NativeEventEmitter` thiếu setup | Verify `addListener` và `removeListeners` có trong Module |
| Latency cao (>1s) | Inference chậm | Set `setIntraOpNumThreads(1)`, hoặc thử NNAPI |
| Crash sau vài phút | Memory leak | Verify tất cả `OnnxTensor` được close trong `finally` |

Để debug sâu hơn, tham khảo file `OpenWakeWord_Android_Audit.md`.

---

## 12. Phụ Lục: Checklist Triển Khai

In ra checklist này, tick từng bước khi implement:

### Setup
- [ ] Cài React Native CLI project (không Expo)
- [ ] Add ONNX Runtime dependency vào `build.gradle`
- [ ] Add `RECORD_AUDIO` permission vào `AndroidManifest.xml`
- [ ] Tạo cấu trúc thư mục `wakeword/`

### Models
- [ ] Download 3 models (mel, embedding, hey_jarvis)
- [ ] Copy vào `android/app/src/main/assets/models/`
- [ ] Verify input/output names bằng Python script
- [ ] Verify models có trong APK sau khi build

### Java Implementation
- [ ] Tạo `AudioCapture.java`
- [ ] Tạo `WakeWordEngine.java`
- [ ] Tạo `WakeWordModule.java` (có `addListener`/`removeListeners`)
- [ ] Tạo `WakeWordPackage.java`
- [ ] Register `WakeWordPackage` trong `MainApplication.java`

### JavaScript
- [ ] Tạo `WakeWordService.js`
- [ ] Setup `NativeEventEmitter` listener
- [ ] Implement permission request
- [ ] Add UI để start/stop và display status

### Testing
- [ ] Test 1: Module loaded — không crash
- [ ] Test 2: Audio flow — RMS thay đổi
- [ ] Test 3: End-to-end — peak score > 0.5
- [ ] Test 4: JS event delivery
- [ ] Run trên ít nhất 2 device khác nhau

### Polish (Optional)
- [ ] Thêm VAD để tiết kiệm pin
- [ ] Tune `DETECTION_THRESHOLD` cho production
- [ ] Add Foreground Service nếu cần background
- [ ] Add error handling và retry logic
- [ ] Add analytics tracking detection events

---

## Tài Liệu Tham Khảo

- **OpenWakeWord:** https://github.com/dscottboggs/openwakeword
- **ONNX Runtime Android:** https://onnxruntime.ai/docs/get-started/with-java.html
- **React Native Native Modules:** https://reactnative.dev/docs/native-modules-android
- **Audit Doc:** `OpenWakeWord_Android_Audit.md` (cùng repo) — dùng khi debug

---

> *Implementation guide này có thể chạy production-ready với một vài tinh chỉnh cho use case cụ thể. Bắt đầu với Test 1, đi tuần tự, mỗi step PASS mới sang step tiếp theo.*
