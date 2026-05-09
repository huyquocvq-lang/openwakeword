# TÀI LIỆU AUDIT: Tích Hợp OpenWakeWord trên Android (React Native)

> **Hướng dẫn debug khi wake word không phát hiện được**

Tài liệu này được thiết kế để audit lại toàn bộ pipeline OpenWakeWord khi tính năng đã implement xong nhưng **KHÔNG detect được wake word**. Đi qua từng bước, đánh dấu pass/fail, tới đâu phát hiện sai thì fix tới đó.

---

## Mục Lục

1. [Tổng quan pipeline & các điểm có thể fail](#1-tổng-quan-pipeline--các-điểm-có-thể-fail)
2. [Pre-flight checklist (kiểm tra trước khi chạy)](#2-pre-flight-checklist)
3. [Stage 1: Audio Capture — Kiểm tra microphone](#3-stage-1-audio-capture)
4. [Stage 2: Mel Spectrogram — Audio → Mel features](#4-stage-2-mel-spectrogram-model)
5. [Stage 3: Embedding Model — Mel → Embedding](#5-stage-3-embedding-model)
6. [Stage 4: Wake Word Classifier — Embedding → Score](#6-stage-4-wake-word-classifier)
7. [Stage 5: Detection logic & Event emission](#7-stage-5-detection-logic--event-emission)
8. [Bảng tra cứu lỗi nhanh (Common pitfalls)](#8-bảng-tra-cứu-lỗi-nhanh)
9. [Logging & Diagnostic code](#9-logging--diagnostic-code)
10. [Test scenarios để verify từng layer](#10-test-scenarios)
11. [Kết luận & next steps](#11-kết-luận--next-steps)

---

## 1. Tổng Quan Pipeline & Các Điểm Có Thể Fail

Pipeline OpenWakeWord trên Android gồm 5 stage nối tiếp nhau. **NẾU BẤT KỲ STAGE NÀO LỖI, toàn bộ pipeline sẽ không detect được wake word.** Audit phải đi tuần tự từ stage 1 đến stage 5.

### Sơ đồ pipeline

```
[1] Microphone (AudioRecord)
       │  ShortArray PCM 16kHz mono, frame 1280 samples (80ms)
       ▼
[2] Mel Spectrogram Model (melspectrogram.onnx)
       │  Output: ~5 mel frames per 80ms, mỗi frame 32 dim
       │  CRITICAL: phải normalize (x/10) + 2
       ▼
[3] Embedding Model (embedding_model.onnx)
       │  Input: window 76 mel frames
       │  Output: 1 embedding vector 96-dim
       ▼
[4] Wake Word Classifier (hey_jarvis_v0.1.onnx)
       │  Input: window 16 embeddings
       │  Output: score (0.0 - 1.0)
       ▼
[5] Detection Logic
       │  if score > threshold && cooldown_ok
       ▼
    Emit event → JS layer
```

### Top 10 nguyên nhân không detect (theo tần suất gặp)

| # | Nguyên nhân | Mô tả | Tần suất |
|---|-------------|-------|----------|
| 1 | **Tên input/output ONNX SAI** | Code hardcode `'input'`, `'input_1'` nhưng model thực tế tên khác → exception bị nuốt | 🔴 RẤT CAO |
| 2 | **Thiếu/sai normalize mel `((x/10)+2)`** | Embedding model nhận giá trị mel chưa scale → embedding garbage → score luôn ~0 | 🔴 CAO |
| 3 | **Audio không phải float `[-1, 1]`** | Quên chia 32768 khi convert Int16 → Float32, hoặc audio bị clip | 🔴 CAO |
| 4 | **Sample rate không phải 16kHz** | AudioRecord khởi tạo sai sample rate, model nhận audio sai tốc độ | 🔴 CAO |
| 5 | **Models không load được từ assets** | File path sai, file không có trong APK, đọc bằng path system | 🟡 TRUNG BÌNH |
| 6 | **Threshold quá cao** | Score thực tế ~0.3-0.4 nhưng threshold = 0.5 → không bao giờ trigger | 🟡 TRUNG BÌNH |
| 7 | **Permission RECORD_AUDIO chưa grant** | AudioRecord khởi tạo OK nhưng read trả về 0 hoặc noise zero | 🟡 TRUNG BÌNH |
| 8 | **Buffer size sliding window sai** | Lưu < 76 mel hoặc < 16 embeddings, model không bao giờ chạy stage cuối | 🟡 TRUNG BÌNH |
| 9 | **Inference loop crash silently** | Try/catch nuốt exception, thread chết mà không có log | 🟡 TRUNG BÌNH |
| 10 | **Microphone bị app khác chiếm** | Một app khác đang record, AudioRecord vẫn init OK nhưng read 0 | 🟢 THẤP |

---

## 2. Pre-flight Checklist

Đánh dấu ☑ vào các mục đã verify. Bất kỳ ☐ nào còn lại = nguyên nhân tiềm năng.

### 2.1. Project Setup

- [ ] **`build.gradle` có dependency:** `implementation 'com.microsoft.onnxruntime:onnxruntime-android:1.17.0'` (hoặc version ≥ 1.16)
- [ ] **`AndroidManifest.xml` có** `<uses-permission android:name="android.permission.RECORD_AUDIO" />`
- [ ] Nếu target Android 14+: có `FOREGROUND_SERVICE_MICROPHONE` permission
- [ ] **`WakeWordPackage` được register trong `MainApplication.kt` → `getPackages()`**
- [ ] App đã được build lại sau khi thêm native module (`npx react-native run-android`, KHÔNG chỉ Metro reload)

### 2.2. Model Files

- [ ] **3 file model ĐÚNG TÊN nằm trong:** `android/app/src/main/assets/models/`
  - `melspectrogram.onnx` (~250KB)
  - `embedding_model.onnx` (~1.5MB)
  - `hey_jarvis_v0.1.onnx` (~150KB)
- [ ] Verify file tồn tại trong APK đã build:

```bash
# Sau khi build APK, check:
unzip -l app/build/outputs/apk/debug/app-debug.apk | grep models/

# Phải thấy 3 file .onnx
```

- [ ] File model download từ source uy tín (OpenWakeWord official repo) — KHÔNG phải file random từ blog post

### 2.3. Permission Runtime

> **Quan trọng:** Android 6+ yêu cầu request runtime permission. Khai báo trong manifest CHƯA ĐỦ.

- [ ] **Code có gọi `PermissionsAndroid.request(RECORD_AUDIO)` trước khi gọi `WakeWordModule.start()`**
- [ ] Verify trong **Settings > Apps > [App của bạn] > Permissions**: Microphone đang ở trạng thái **Allowed**

> 💡 **TIP:** Cách nhanh nhất để loại trừ permission issue: vào Settings > Apps, force stop app, revoke microphone permission, mở lại app và xem có request hay không.

---

## 3. Stage 1: Audio Capture

Đây là stage đầu tiên cần verify. Nếu audio không vào, mọi thứ phía sau đều fail.

### 3.1. Verify AudioRecord khởi tạo thành công

Trong `AudioCapture.kt`, sau khi tạo AudioRecord, **KIỂM TRA state**:

```kotlin
audioRecord = AudioRecord(
    MediaRecorder.AudioSource.MIC,
    16000,                              // ← phải là 16000
    AudioFormat.CHANNEL_IN_MONO,        // ← phải là MONO
    AudioFormat.ENCODING_PCM_16BIT,     // ← phải là 16BIT
    bufferSize
)

// CRITICAL CHECK:
if (audioRecord?.state != AudioRecord.STATE_INITIALIZED) {
    Log.e("WakeWord", "AudioRecord init FAILED!")
    throw IllegalStateException("AudioRecord init failed")
}
Log.d("WakeWord", "AudioRecord init OK, sample rate: ${audioRecord?.sampleRate}")
```

- [ ] **Log có in `'AudioRecord init OK'`?**
- [ ] **Sample rate trong log = 16000?**

### 3.2. Verify audio data thực sự đến

Đây là test quan trọng nhất của stage này. Thêm log vào audio loop:

```kotlin
thread(name = "AudioCaptureThread", priority = Thread.MAX_PRIORITY) {
    val buffer = ShortArray(FRAME_SIZE)
    var frameCount = 0
    while (isRecording) {
        val read = audioRecord?.read(buffer, 0, FRAME_SIZE) ?: 0
        if (read == FRAME_SIZE) {
            // Tính RMS (root mean square) để biết có sound thật không
            var sum = 0.0
            var maxVal = 0
            for (s in buffer) {
                sum += (s * s).toDouble()
                if (Math.abs(s.toInt()) > maxVal) maxVal = Math.abs(s.toInt())
            }
            val rms = Math.sqrt(sum / FRAME_SIZE)

            frameCount++
            if (frameCount % 25 == 0) {  // log mỗi ~2s
                Log.d("WakeWord", "Frame $frameCount: RMS=$rms, MAX=$maxVal")
            }
            onAudioFrame(buffer.copyOf())
        } else {
            Log.w("WakeWord", "Read returned $read instead of $FRAME_SIZE")
        }
    }
}
```

#### Cách interpret log RMS/MAX

| Tình huống | Giá trị log | Kết luận |
|------------|-------------|----------|
| Im lặng (mic phòng yên) | RMS: 50-300, MAX: 200-800 | ✅ OK — đây là background noise bình thường |
| Nói gần mic | RMS: 1000-5000, MAX: 8000-25000 | ✅ OK — audio đang vào |
| **RMS = 0, MAX = 0** | **Tất cả frames = 0** | 🔴 **LỖI**: Permission denied, mic bị app khác chiếm, hoặc emulator không có mic |
| **MAX = 32767 liên tục** | **Audio bị clip** | 🟡 Mic hardware lỗi hoặc gain quá cao |
| **Read trả về < 1280** | **Warning lặp** | 🔴 Buffer size quá nhỏ, hoặc record bị stop |

- [ ] **Audio frame có đến đều đặn (frameCount tăng liên tục)?**
- [ ] **RMS thay đổi khi nói vào mic (~5000+) vs im lặng (~100)?**

> ⚠️ **EMULATOR WARNING:** Android emulator KHÔNG record được mic mặc định. Phải config emulator → Microphone → "Virtual microphone uses host audio input". **Tốt nhất test trên thiết bị thật.**

---

## 4. Stage 2: Mel Spectrogram Model

### 4.1. Verify model load thành công

Bug phổ biến: file path sai → exception ở init nhưng bị nuốt → engine null → no error nhưng cũng không detect.

```kotlin
private fun loadModel(assetPath: String): OrtSession {
    Log.d("WakeWord", "Loading model from: $assetPath")
    val modelBytes = try {
        context.assets.open(assetPath).readBytes()
    } catch (e: Exception) {
        Log.e("WakeWord", "FAILED to read $assetPath: ${e.message}")
        throw e
    }
    Log.d("WakeWord", "Model bytes loaded: ${modelBytes.size}")

    val session = ortEnv.createSession(modelBytes, sessionOptions)
    Log.d("WakeWord", "Session created. Inputs: ${session.inputNames}, Outputs: ${session.outputNames}")
    return session
}
```

- [ ] **Log có in `'Model bytes loaded'` với size ≈ kích thước file thật?**
- [ ] **Log có in input names và output names cho cả 3 model?**

### 4.2. ⚠️ CRITICAL: Verify input/output names

Đây là **nguyên nhân FAIL số 1**. Code gốc hardcode tên input nhưng model thực tế có thể khác. **Bắt buộc phải in ra và update code cho khớp.**

#### Tên input thường gặp:

| Model | Input name có thể là | Output name có thể là |
|-------|---------------------|----------------------|
| `melspectrogram.onnx` | `input` \| `input_1` \| `x` | `output` \| `output_1` \| `Identity` |
| `embedding_model.onnx` | `input_1` \| `input` \| `x` | `output_1` \| `output` \| `Identity` |
| `hey_jarvis_v0.1.onnx` | `onnx::Flatten_0` \| `input` \| `input_1` | `output` \| `dense` \| `Identity` |

#### Cách FIX an toàn — luôn lấy tên động:

```kotlin
// Thay vì:
val inputs = mapOf("input" to inputTensor)  // ← FRAGILE

// Hãy dùng:
val inputName = melSession!!.inputNames.iterator().next()
val inputs = mapOf(inputName to inputTensor)

// Tương tự với output:
val outputName = melSession!!.outputNames.iterator().next()
val outputData = output.get(outputName).get().value
```

- [ ] **Code dùng `inputNames` động hay hardcode? Nếu hardcode → SỬA ngay**

### 4.3. Verify mel output shape & values

Sau khi run mel model, log shape và sample values:

```kotlin
val output = melSession!!.run(inputs)
val outputName = melSession!!.outputNames.iterator().next()
val outputValue = output.get(outputName).get()

// Log shape
val shape = outputValue.info.shape
Log.d("WakeWord", "Mel output shape: ${shape.contentToString()}")
// Expected: [1, 1, N, 32] với N ≈ 5 cho 80ms audio

// Log sample values BEFORE normalize
@Suppress("UNCHECKED_CAST")
val melData = outputValue.value as Array<Array<Array<FloatArray>>>
if (melData[0][0].isNotEmpty()) {
    val firstFrame = melData[0][0][0]
    Log.d("WakeWord", "Mel raw[0..4]: ${firstFrame.take(5)}")
    Log.d("WakeWord", "Mel raw min: ${firstFrame.min()}, max: ${firstFrame.max()}")
}
```

#### Giá trị mong đợi

- **Shape:** `[1, 1, ~5, 32]`. Nếu shape là `[1, 32, 5]` hoặc `[N, 32]` → cách parse output của bạn đang **SAI**.
- **Mel raw values trước normalize:** range thường trong `[0, 80]` với silence quanh `0-5`, speech `10-50`.
- **Mel values sau normalize `((x/10)+2)`:** range thường trong `[-2, 10]`.

> 🔴 **CRITICAL:** OpenWakeWord normalize mel bằng `(x/10)+2` **TRƯỚC** khi feed vào embedding model. Đây là **nguyên nhân fail số 2** nếu bị quên. Verify trong code:
> ```kotlin
> frame[j] = (rawMel / 10.0f) + 2.0f
> ```

- [ ] **Mel output shape là `[1, 1, N, 32]`?**
- [ ] Mel values KHÁC NHAU giữa silence và speech?
- [ ] **Normalize `(x/10)+2` đã được apply?**

---

## 5. Stage 3: Embedding Model

### 5.1. Verify input shape

Embedding model nhận input shape `[1, 76, 32, 1]`. Sai shape → exception hoặc embedding garbage.

```kotlin
// Kiểm tra:
val expectedShape = embeddingSession!!.inputInfo[
    embeddingSession!!.inputNames.iterator().next()
]
Log.d("WakeWord", "Embedding expected input: ${expectedShape}")

// Trước khi feed input:
Log.d("WakeWord", "Mel window size: ${melWindow.size}")  // Phải = 76
Log.d("WakeWord", "Each mel frame size: ${melWindow[0].size}")  // Phải = 32
```

### 5.2. Verify embedding output

```kotlin
val output = embeddingSession!!.run(inputs)
@Suppress("UNCHECKED_CAST")
val embData = output[0].value as Array<Array<Array<FloatArray>>>
val embedding = embData[0][0][0]

Log.d("WakeWord", "Embedding shape ok, dim=${embedding.size}")
Log.d("WakeWord", "Emb sample: ${embedding.take(5)}")
Log.d("WakeWord", "Emb min=${embedding.min()}, max=${embedding.max()}, " +
    "mean=${embedding.average()}")
```

#### Embedding lành mạnh phải có

- **Dim = 96**
- **Values KHÔNG ALL ZERO** (nếu all zero → mel input sai hoặc model corrupt)
- **Range thường `[-2, 2]`**, có cả giá trị âm và dương
- **KHÁC NHAU giữa silence và speech** (compare 2 lần log)

- [ ] **Embedding dim = 96?**
- [ ] **Embedding values khác nhau giữa silence và speech?**
- [ ] Không có NaN/Infinity trong embedding?

> 🟡 **DEBUG:** Nếu embedding ALL ZERO hoặc NaN → 99% là input mel sai (hoặc chưa normalize, hoặc shape sai). **Quay lại Section 4 verify mel.**

---

## 6. Stage 4: Wake Word Classifier

### 6.1. Verify input shape

Input shape: `[1, 16, 96]`. **KHÔNG phải `[1, 16, 96, 1]` hay `[16, 96]`.**

```kotlin
// Verify trước khi feed:
Log.d("WakeWord", "Embedding window size: ${embWindow.size}")  // = 16
Log.d("WakeWord", "Each emb dim: ${embWindow[0].size}")  // = 96
// Total flat array size: 16 * 96 = 1536
```

### 6.2. Log score liên tục

Đây là **test quan trọng nhất** để biết model có "hiểu" wake word hay không. Bỏ threshold tạm thời, log MỌI score:

```kotlin
// Trong runWakeWordModel:
val score = scoreData[0][0]

// Log MỌI score, không filter:
Log.d("WakeWord_SCORE", "score=%.4f".format(score))

// Tạm thời comment threshold:
// if (score >= DETECTION_THRESHOLD && cooldownOk) {
//     onDetection(score)
// }

// Log peak để biết max score đạt được:
if (score > maxScoreSeen) {
    maxScoreSeen = score
    Log.w("WakeWord_PEAK", "NEW PEAK: $maxScoreSeen")
}
```

#### Test protocol

1. Khởi động app, im lặng 10 giây → ghi lại range score (background)
2. Nói các từ ngẫu nhiên (KHÔNG phải wake word) 10 giây → ghi range
3. Nói "hey jarvis" rõ ràng 10 lần, mỗi lần cách 2-3s → ghi peak
4. Nói "hey jarvis" thì thầm 5 lần → ghi peak

#### Interpret kết quả

| Test | Score range mong đợi | Nếu khác → nguyên nhân |
|------|---------------------|----------------------|
| Im lặng | `0.0001 - 0.05` | Nếu cao bất thường (>0.2) → mel/embedding pipeline có bug, output không phải distribution thật của model |
| Nói từ random | `0.001 - 0.15` | Nếu = im lặng → model không nhận audio variance → kiểm tra audio scaling |
| **Nói "hey jarvis" rõ** | **Peak `0.6 - 0.99`** | 🔴 Nếu peak < 0.3 → pipeline có bug nghiêm trọng. Nếu peak 0.3-0.5 → giảm threshold hoặc kiểm tra audio quality |
| Whisper "hey jarvis" | Peak `0.2 - 0.6` | Bình thường — wake word detection yếu với whisper |

- [ ] **Score thay đổi rõ rệt giữa các test scenarios?**
- [ ] **Peak score khi nói "hey jarvis" rõ ràng > 0.5?**

> 🟡 **DECISION POINT:** Nếu peak score < 0.3 dù phát âm rõ ràng → **99% pipeline bug** (không phải threshold). Quay lại stage 1-3 audit. Nếu peak 0.3-0.5 → có thể giảm threshold xuống 0.3 cho dev, nhưng vẫn nên audit lại để đạt > 0.5.

---

## 7. Stage 5: Detection Logic & Event Emission

### 7.1. Verify threshold logic

```kotlin
if (score >= DETECTION_THRESHOLD &&
    now - lastDetectionTime > DETECTION_COOLDOWN_MS) {
    Log.w("WakeWord", "DETECTION! score=$score")
    lastDetectionTime = now
    onDetection(score)
} else if (score >= DETECTION_THRESHOLD) {
    Log.d("WakeWord", "Score ${score} > threshold but in cooldown")
}
```

- [ ] **Log có in `'DETECTION!'` khi nói wake word?**
- [ ] Cooldown không quá dài (gợi ý 2000ms)?

### 7.2. Verify event emission

Score đạt threshold nhưng JS không nhận event = bug ở bridge.

```kotlin
private fun emitEvent(eventName: String, score: Float) {
    Log.d("WakeWord", "Emitting event: $eventName, score=$score")

    val context = reactApplicationContext
    if (!context.hasActiveCatalystInstance()) {
        Log.e("WakeWord", "No active catalyst! Event lost.")
        return
    }

    val params = Arguments.createMap().apply {
        putDouble("score", score.toDouble())
        putDouble("timestamp", System.currentTimeMillis().toDouble())
    }
    context.getJSModule(
        DeviceEventManagerModule.RCTDeviceEventEmitter::class.java
    ).emit(eventName, params)
}
```

- [ ] Log `'Emitting event'` xuất hiện khi detect?
- [ ] **JS layer có dùng `NativeEventEmitter(WakeWordModule)`, KHÔNG phải `DeviceEventEmitter`?**
- [ ] **Có `addListener('onWakeWordDetected', ...)` trước khi gọi `start()`?**
- [ ] **Tên event ở native (`'onWakeWordDetected'`) khớp CHÍNH XÁC với tên ở JS?**
- [ ] **`WakeWordModule` có method `addListener(name)` và `removeListeners(count)` (required cho RN ≥ 0.65)?**

---

## 8. Bảng Tra Cứu Lỗi Nhanh

| Triệu chứng | Nguyên nhân khả năng | Cách fix |
|-------------|---------------------|----------|
| **Không có log nào từ `WakeWord` tag** | Native module chưa được register, hoặc `start()` chưa được gọi | Verify `MainApplication.kt` → `getPackages()` |
| **AudioRecord init OK nhưng RMS = 0** | Permission chưa grant runtime, hoặc emulator không có mic | `PermissionsAndroid.request` + test thiết bị thật |
| **Crash `'Failed to load model'`** | File path sai hoặc file không có trong APK | Check `unzip -l app.apk \| grep models` và đường dẫn `'models/melspectrogram.onnx'` |
| **Crash `'Invalid input name X'`** | Hardcode input name không khớp model | Dùng `inputNames.iterator().next()` thay vì hardcode |
| **Embedding all zeros** | Mel input shape sai, hoặc chưa normalize `(/10)+2` | Verify shape `[1,76,32,1]` và normalize |
| **Embedding NaN** | Audio không scale về `[-1, 1]` | `buffer[i] / 32768.0f` |
| **Score luôn ~0.001** | Embedding garbage do mel sai | Quay lại stage 2 |
| **Score luôn ~0.5** | Output parsing sai, đang đọc nhầm tensor | Log shape output, verify `[1, 1]` hoặc `[1]` |
| **Score đúng nhưng JS không nhận event** | `NativeEventEmitter` setup sai, hoặc tên event lệch | Check Section 7.2 |
| **Detect được vài lần đầu rồi tắt** | Buffer leak hoặc thread crash silent | Add try-catch toàn bộ inference loop, log exception |
| **Detect khi nói nhiều từ khác** | Threshold quá thấp | Tăng threshold lên 0.6-0.7, hoặc dùng version model mới hơn |
| **Latency cao (>1s)** | Inference trên main thread, hoặc threadnum > 1 gây contention | `setIntraOpNumThreads(1)`, chạy thread riêng |

---

## 9. Logging & Diagnostic Code

Dán toàn bộ block này vào `WakeWordEngine` và `AudioCapture` để có log đầy đủ. **SAU KHI debug xong nhớ remove hoặc set log level WARN.**

### 9.1. Diagnostic state object

```kotlin
// Trong WakeWordEngine, thêm:
private var stats = DiagStats()

data class DiagStats(
    var audioFrameCount: Int = 0,
    var melFrameCount: Int = 0,
    var embeddingCount: Int = 0,
    var scoreCount: Int = 0,
    var maxScore: Float = 0f,
    var lastAudioRms: Double = 0.0,
    var lastEmbeddingMean: Float = 0f,
    var lastError: String? = null
) {
    fun dump(): String =
        "audio=$audioFrameCount mel=$melFrameCount emb=$embeddingCount " +
        "score=$scoreCount maxScore=%.4f rms=%.1f embMean=%.4f err=$lastError"
            .format(maxScore, lastAudioRms, lastEmbeddingMean)
}

// Schedule dump mỗi 5s:
Handler(Looper.getMainLooper()).postDelayed(object : Runnable {
    override fun run() {
        Log.i("WakeWord_STATS", stats.dump())
        Handler(Looper.getMainLooper()).postDelayed(this, 5000)
    }
}, 5000)
```

### 9.2. Lệnh adb hữu ích

```bash
# Filter chỉ log của WakeWord:
adb logcat -s WakeWord:* WakeWord_SCORE:* WakeWord_STATS:* WakeWord_PEAK:*

# Clear log trước khi test:
adb logcat -c

# Save log ra file để phân tích:
adb logcat -s WakeWord:* > wakeword_debug.log

# Check microphone permission:
adb shell dumpsys package <your.package.name> | grep RECORD_AUDIO
```

---

## 10. Test Scenarios

Chạy theo thứ tự này. **Mỗi test PASS mới sang test tiếp theo.**

### Test 1: Smoke test
- **Mục tiêu:** Verify module load và start không crash.
- **Action:** Gọi `WakeWordModule.start()` từ JS. Đợi 5s.
- **Pass criteria:**
  - Không có crash trong logcat
  - Log: `'AudioRecord init OK'`, `'Model bytes loaded'` x3, `'Session created'` x3

### Test 2: Audio flow
- **Mục tiêu:** Verify audio đang đến.
- **Action:** Im lặng 5s, sau đó nói "a a a" liên tục 5s.
- **Pass criteria:**
  - `audioFrameCount` tăng đều (~12-13 frames/s)
  - RMS thay đổi rõ giữa silence và speech (gấp ít nhất 5x)

### Test 3: Mel pipeline
- **Mục tiêu:** Verify mel features khác nhau giữa silence và speech.
- **Action:** Log mel[0][0] mỗi 1s. Im lặng 5s, sau đó nói liên tục 5s.
- **Pass criteria:** Vector mel[0..4] khác nhau rõ giữa 2 phase.

### Test 4: Embedding pipeline
- **Mục tiêu:** Verify embedding response đúng.
- **Action:** Log embedding mean mỗi lần generate. Im lặng vs speech.
- **Pass criteria:** `embeddingMean` khác nhau (delta > 0.1).

### Test 5: End-to-end (CRITICAL)
- **Mục tiêu:** Verify model thực sự nhận diện được "hey jarvis".
- **Action:** Disable threshold (log mọi score). Nói "hey jarvis" 10 lần, cách nhau 3s. Cách mic 30cm, môi trường yên tĩnh.
- **Pass criteria:**
  - Peak score đạt > 0.5 ở ít nhất 7/10 lần
  - Score lúc bình thường < 0.1

### Test 6: Event delivery
- **Mục tiêu:** Verify JS nhận được event.
- **Action:** Enable threshold = 0.5. Nói "hey jarvis". `console.log` trong listener.
- **Pass criteria:** `console.log` xuất hiện trên Metro với `{ score, timestamp }`.

---

## 11. Kết Luận & Next Steps

### 11.1. Quy trình audit khuyến nghị

1. Đi qua **Section 2 (Pre-flight)** — sửa hết các ☐
2. Chạy **Test 1 (Smoke test)** — fix crashes nếu có
3. Add diagnostic code từ **Section 9** — chạy app 30s, capture logs
4. Phân tích log theo **Section 3-7**, identify stage nào fail
5. Áp dụng fix từ bảng **Section 8**
6. Chạy lại **Test 5 (End-to-end)** để verify

### 11.2. Nếu vẫn không work sau audit

- Thử model khác: `'alexa_v0.1.onnx'` hoặc `'hey_mycroft_v0.1.onnx'` để loại trừ vấn đề ở model `'hey_jarvis'` cụ thể
- Thử trên thiết bị khác (Android version khác, brand khác)
- **Compare với reference Python implementation:** chạy `openwakeword` Python trên PC với cùng audio recording, xem score có > 0.5 không. Nếu Python cũng fail → audio quality issue. Nếu Python OK mà mobile fail → bug ở native code.
- Capture audio thật từ AudioRecord ra file `.pcm` 16kHz mono, chạy script Python verify

### 11.3. Tools Python để verify ngoài luồng

```python
# pip install openwakeword
import numpy as np
from openwakeword.model import Model

# Load audio đã capture từ Android (PCM 16-bit, 16kHz, mono)
with open('captured.pcm', 'rb') as f:
    raw = f.read()
audio = np.frombuffer(raw, dtype=np.int16)

model = Model(wakeword_models=['hey_jarvis_v0.1'])

# Process trong chunks 1280 samples (giống Android)
chunk_size = 1280
for i in range(0, len(audio) - chunk_size, chunk_size):
    chunk = audio[i:i + chunk_size]
    prediction = model.predict(chunk)
    score = prediction['hey_jarvis_v0.1']
    if score > 0.1:
        print(f'Chunk {i // chunk_size}: score={score:.4f}')
```

Cách capture audio từ Android để chạy Python verify:

```kotlin
// Trong AudioCapture, save 30s đầu ra file:
private val captureFile = File(context.filesDir, "captured.pcm")
private val captureStream = FileOutputStream(captureFile)
private var capturedSamples = 0

// Trong loop, sau khi read:
if (capturedSamples < 16000 * 30) {  // 30s
    val byteBuffer = ByteBuffer.allocate(buffer.size * 2)
        .order(ByteOrder.LITTLE_ENDIAN)
    buffer.forEach { byteBuffer.putShort(it) }
    captureStream.write(byteBuffer.array())
    capturedSamples += buffer.size
}

// Pull về máy:
// adb pull /data/data/<package>/files/captured.pcm .
```

---

> *Đây là tài liệu sống. Khi audit phát hiện thêm các vấn đề mới, update vào Section 8 (bảng tra cứu) để team sau đỡ mất công.*