package com.openwakeword;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.Iterator;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtException;
import ai.onnxruntime.OrtSession;

/**
 * OpenWakeWord 3-stage inference pipeline:
 *
 *   PCM (16 kHz, int16) -> Mel spectrogram -> Embedding -> Wake-word score
 *
 * The pipeline is fed one 1280-sample (80 ms) frame at a time via
 * {@link #processAudioFrame(short[])}. For every audio frame, the mel model
 * produces a few new mel frames (each = 32 mel bins). We accumulate mel frames
 * in a sliding window of 76 frames; when full we run the embedding model to
 * produce one 96-dim embedding. We accumulate embeddings in a sliding window
 * of 16 and run the wake-word model on every new embedding to obtain a score
 * in [0, 1]. The score is delivered to the caller via {@link ScoreCallback}.
 *
 * Critical implementation rules (do not change):
 *   - Input/output names are read dynamically via getInputNames()/getOutputNames().
 *     The hey_jarvis model uses unusual names like "onnx::Flatten_0" and "39"
 *     that should not be hard-coded.
 *   - Audio is scaled by 1/32768.0f to map int16 -> [-1, 1] float.
 *   - Mel features are normalized as (x / 10) + 2 before being fed to the
 *     embedding model. This matches the openwakeword Python reference.
 *   - Tensors are closed in finally blocks; OrtSession.Result is used in
 *     try-with-resources.
 *   - processAudioFrame() and release() are synchronized.
 *   - intraOpNumThreads is set to 1 to keep CPU/battery cost down.
 */
public class WakeWordEngine {

    private static final String TAG = "WakeWord";

    // OpenWakeWord pipeline — matches the working Android-only reference:
    //   - Audio captured via AudioSource.MIC, scaled to [-1, 1] via / 32768
    //   - Mel post-norm: (x / 10) + 2
    //   - One embedding per 1280-sample audio chunk
    //   - One wake-word inference per audio chunk on the last 16 embeddings
    //   - No RMS normalisation, no audio-effect manipulation
    private static final int MEL_BINS = 32;
    private static final int EMBEDDING_WINDOW = 76;   // mel frames per embedding inference
    private static final int EMBEDDING_DIM = 96;
    private static final int WAKEWORD_WINDOW = 16;    // embeddings per wake-word inference

    // Asset paths.
    private static final String MEL_ASSET = "models/melspectrogram.onnx";
    private static final String EMB_ASSET = "models/embedding_model.onnx";
    private static final String WW_ASSET  = "models/hey_jarvis_v0.1.onnx";

    public interface ScoreCallback {
        void onScore(float score);
    }

    private OrtEnvironment env;
    private OrtSession melSession;
    private OrtSession embeddingSession;
    private OrtSession wakewordSession;

    private String melInputName;
    private String embeddingInputName;
    private String wakewordInputName;

    // Sliding buffers.
    private final ArrayDeque<float[]> melBuffer = new ArrayDeque<>();
    private final ArrayDeque<float[]> embeddingBuffer = new ArrayDeque<>();

    private ScoreCallback callback;
    private volatile boolean initialized = false;

    // Debug counters (logged once on first inference + periodically).
    private int melInferenceCount = 0;
    private int embeddingInferenceCount = 0;
    private int wakewordInferenceCount = 0;
    private float scoreSum = 0f;
    private float scoreMax = 0f;
    private int scoreSampleCount = 0;

    public synchronized boolean initialize(Context context) {
        if (initialized) {
            Log.w(TAG, "WakeWordEngine.initialize: already initialized");
            return true;
        }

        try {
            env = OrtEnvironment.getEnvironment();

            OrtSession.SessionOptions opts = new OrtSession.SessionOptions();
            opts.setIntraOpNumThreads(1);
            opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.BASIC_OPT);

            AssetManager assets = context.getAssets();
            byte[] melBytes = readAsset(assets, MEL_ASSET);
            byte[] embBytes = readAsset(assets, EMB_ASSET);
            byte[] wwBytes  = readAsset(assets, WW_ASSET);

            melSession       = env.createSession(melBytes, opts);
            embeddingSession = env.createSession(embBytes, opts);
            wakewordSession  = env.createSession(wwBytes, opts);

            // Dynamic input names — model files may use unusual identifiers
            // (e.g. "onnx::Flatten_0", "input_1") so we never hard-code them.
            melInputName       = melSession.getInputNames().iterator().next();
            embeddingInputName = embeddingSession.getInputNames().iterator().next();
            wakewordInputName  = wakewordSession.getInputNames().iterator().next();

            Log.d(TAG, "WakeWordEngine initialized: "
                    + "mel.in=" + melInputName + ", "
                    + "emb.in=" + embeddingInputName + ", "
                    + "ww.in="  + wakewordInputName);

            initialized = true;
            return true;
        } catch (Throwable t) {
            Log.e(TAG, "WakeWordEngine.initialize failed", t);
            release();
            return false;
        }
    }

    public void setCallback(ScoreCallback callback) {
        this.callback = callback;
    }

    /**
     * Feed one 1280-sample (80 ms) audio frame into the pipeline. Safe to call
     * from the audio thread; will run all three ONNX sessions sequentially.
     */
    public synchronized void processAudioFrame(short[] frame) {
        if (!initialized) {
            return;
        }
        try {
            // --- Stage 1: mel ---
            float[][] newMelFrames = runMelModel(frame);
            for (float[] mf : newMelFrames) {
                melBuffer.add(mf);
            }
            // Cap mel buffer at the window — embedding always uses the
            // latest 76 frames (matching the parity-tested pipeline).
            while (melBuffer.size() > EMBEDDING_WINDOW) {
                melBuffer.removeFirst();
            }
            if (melBuffer.size() < EMBEDDING_WINDOW) {
                return;
            }

            // --- Stage 2: embedding (one per audio chunk) ---
            float[] embedding = runEmbeddingModel(melBuffer);
            embeddingBuffer.add(embedding);
            while (embeddingBuffer.size() > WAKEWORD_WINDOW) {
                embeddingBuffer.removeFirst();
            }
            if (embeddingBuffer.size() < WAKEWORD_WINDOW) {
                return;
            }

            // --- Stage 3: wake-word ---
            float score = runWakewordModel(embeddingBuffer);
            ScoreCallback cb = callback;
            if (cb != null) {
                cb.onScore(score);
            }
        } catch (Throwable t) {
            Log.e(TAG, "processAudioFrame failed", t);
        }
    }

    private float[][] runMelModel(short[] pcm) throws OrtException {
        // Match the working Android reference exactly:
        //     floatBuffer[i] = audioBuffer[i] / 32768.0f
        // Audio is normalised to [-1, 1] before being fed to the mel model.
        // No RMS normalisation, no extra preprocessing. The mel model + mel
        // post-norm (x/10 + 2) below were trained on this scale.
        int n = pcm.length;
        float[] floats = new float[n];
        for (int i = 0; i < n; i++) {
            floats[i] = pcm[i] / 32768.0f;
        }
        float[][] input = new float[][] { floats };

        OnnxTensor tensor = OnnxTensor.createTensor(env, input);
        try {
            try (OrtSession.Result result =
                         melSession.run(Collections.singletonMap(melInputName, tensor))) {
                // Mel output shape: [1, 1, time, 32]. Time is dim 2.
                float[][][][] raw = (float[][][][]) result.get(0).getValue();
                int time = raw[0][0].length;

                if (melInferenceCount == 0) {
                    Log.d(TAG, "Mel output shape: ["
                            + raw.length + ", "
                            + raw[0].length + ", "
                            + time + ", "
                            + raw[0][0][0].length + "]");
                }

                // Apply (x / 10) + 2 post-normalization to match openwakeword's
                // Python pipeline. The embedding model was trained on this
                // normalised feature space.
                float[][] frames = new float[time][MEL_BINS];
                float minVal = Float.MAX_VALUE;
                float maxVal = -Float.MAX_VALUE;
                for (int t = 0; t < time; t++) {
                    for (int j = 0; j < MEL_BINS; j++) {
                        float v = (raw[0][0][t][j] / 10.0f) + 2.0f;
                        frames[t][j] = v;
                        if (v < minVal) minVal = v;
                        if (v > maxVal) maxVal = v;
                    }
                }

                // Diagnostic every ~4s. For speech, post-norm should range
                // roughly -8 (silence floor) to +5. If max stays at -8 the
                // mel input scale is wrong; if it sticks near 0 the pipeline
                // works but audio is nearly silent.
                if (melInferenceCount % 50 == 0) {
                    Log.d(TAG, "Mel post-norm range (frame " + melInferenceCount
                            + "): min=" + minVal + ", max=" + maxVal);
                }
                melInferenceCount++;
                return frames;
            }
        } finally {
            tensor.close();
        }
    }

    private float[] runEmbeddingModel(ArrayDeque<float[]> mel) throws OrtException {
        // Embedding input shape: [batch=1, 76, 32, 1].
        float[][][][] input = new float[1][EMBEDDING_WINDOW][MEL_BINS][1];

        // Take the last EMBEDDING_WINDOW frames from the deque.
        Iterator<float[]> it = mel.iterator();
        int skip = mel.size() - EMBEDDING_WINDOW;
        for (int i = 0; i < skip; i++) {
            it.next();
        }
        for (int t = 0; t < EMBEDDING_WINDOW; t++) {
            float[] mf = it.next();
            for (int j = 0; j < MEL_BINS; j++) {
                input[0][t][j][0] = mf[j];
            }
        }

        OnnxTensor tensor = OnnxTensor.createTensor(env, input);
        try {
            try (OrtSession.Result result =
                         embeddingSession.run(Collections.singletonMap(embeddingInputName, tensor))) {
                // Embedding output shape: [1, 1, 1, 96].
                float[][][][] raw = (float[][][][]) result.get(0).getValue();
                if (embeddingInferenceCount == 0) {
                    Log.d(TAG, "Embedding output shape: ["
                            + raw.length + ", "
                            + raw[0].length + ", "
                            + raw[0][0].length + ", "
                            + raw[0][0][0].length + "]");
                    Log.d(TAG, "Embedding sample[0..3]: "
                            + raw[0][0][0][0] + ", "
                            + raw[0][0][0][1] + ", "
                            + raw[0][0][0][2] + ", "
                            + raw[0][0][0][3]);
                }
                float[] emb = new float[EMBEDDING_DIM];
                float embMin = Float.MAX_VALUE;
                float embMax = -Float.MAX_VALUE;
                for (int j = 0; j < EMBEDDING_DIM; j++) {
                    float v = raw[0][0][0][j];
                    emb[j] = v;
                    if (v < embMin) embMin = v;
                    if (v > embMax) embMax = v;
                }
                if (embeddingInferenceCount % 50 == 0) {
                    Log.d(TAG, "Embedding range (frame " + embeddingInferenceCount
                            + "): min=" + embMin + ", max=" + embMax);
                }
                embeddingInferenceCount++;
                return emb;
            }
        } finally {
            tensor.close();
        }
    }

    private float runWakewordModel(ArrayDeque<float[]> embeddings) throws OrtException {
        // Wake-word input shape: [1, 16, 96].
        float[][][] input = new float[1][WAKEWORD_WINDOW][EMBEDDING_DIM];

        Iterator<float[]> it = embeddings.iterator();
        int skip = embeddings.size() - WAKEWORD_WINDOW;
        for (int i = 0; i < skip; i++) {
            it.next();
        }
        for (int t = 0; t < WAKEWORD_WINDOW; t++) {
            float[] e = it.next();
            System.arraycopy(e, 0, input[0][t], 0, EMBEDDING_DIM);
        }

        OnnxTensor tensor = OnnxTensor.createTensor(env, input);
        try {
            try (OrtSession.Result result =
                         wakewordSession.run(Collections.singletonMap(wakewordInputName, tensor))) {
                // Output shape: [1, 1].
                float[][] raw = (float[][]) result.get(0).getValue();
                float score = raw[0][0];
                if (wakewordInferenceCount == 0) {
                    Log.d(TAG, "WakeWord output shape: ["
                            + raw.length + ", " + raw[0].length + "]");
                    Log.d(TAG, "WakeWord first score: " + score);
                }
                wakewordInferenceCount++;

                // Periodic stats every ~5s (62 inferences @ 12.5Hz).
                scoreSum += score;
                if (score > scoreMax) {
                    scoreMax = score;
                }
                scoreSampleCount++;
                if (scoreSampleCount >= 62) {
                    Log.d(TAG, "Score stats over " + scoreSampleCount
                            + " samples: avg=" + (scoreSum / scoreSampleCount)
                            + ", max=" + scoreMax);
                    scoreSum = 0f;
                    scoreMax = 0f;
                    scoreSampleCount = 0;
                }
                return score;
            }
        } finally {
            tensor.close();
        }
    }

    private static byte[] readAsset(AssetManager assets, String path) throws IOException {
        try (InputStream is = assets.open(path);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    public synchronized void release() {
        initialized = false;
        try {
            if (wakewordSession != null) {
                wakewordSession.close();
            }
        } catch (Throwable t) {
            Log.w(TAG, "wakewordSession.close failed", t);
        }
        try {
            if (embeddingSession != null) {
                embeddingSession.close();
            }
        } catch (Throwable t) {
            Log.w(TAG, "embeddingSession.close failed", t);
        }
        try {
            if (melSession != null) {
                melSession.close();
            }
        } catch (Throwable t) {
            Log.w(TAG, "melSession.close failed", t);
        }
        wakewordSession = null;
        embeddingSession = null;
        melSession = null;
        melBuffer.clear();
        embeddingBuffer.clear();
        melInferenceCount = 0;
        embeddingInferenceCount = 0;
        wakewordInferenceCount = 0;
        scoreSum = 0f;
        scoreMax = 0f;
        scoreSampleCount = 0;
        Log.d(TAG, "WakeWordEngine released");
    }
}
