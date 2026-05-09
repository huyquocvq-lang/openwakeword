package com.openwakeword;

import android.util.Log;

import androidx.annotation.NonNull;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.modules.core.DeviceEventManagerModule;

/**
 * React Native bridge for the OpenWakeWord pipeline.
 *
 * JS surface:
 *   start(threshold: number) -> Promise<boolean>
 *   stop() -> Promise<boolean>
 *   isRunning() -> Promise<boolean>
 *   addListener(eventName: string)         // required for NativeEventEmitter
 *   removeListeners(count: number)         // required for NativeEventEmitter
 *
 * Emits the event "WakeWordDetected" with payload { score, timestamp } when
 * the wake-word score crosses the configured threshold, with a short cooldown
 * to avoid duplicate detections from a single utterance.
 */
public class WakeWordModule extends ReactContextBaseJavaModule {

    private static final String TAG = "WakeWord";
    private static final String MODULE_NAME = "WakeWordModule";
    private static final String EVENT_DETECTED = "WakeWordDetected";
    private static final String EVENT_SCORE = "WakeWordScore";

    private static final long COOLDOWN_MS = 1500L;
    private static final long SCORE_EMIT_THROTTLE_MS = 100L;
    // Reference Android implementation triggers detection at score > 0.05.
    // openwakeword wake-word models on mobile typically peak at 0.1–0.5,
    // not 0.8+. Anything > 0.05–0.10 is a confident detection.
    private static final float DEFAULT_THRESHOLD = 0.05f;

    private final ReactApplicationContext reactContext;

    private AudioCapture audioCapture;
    private WakeWordEngine engine;
    private float threshold = DEFAULT_THRESHOLD;
    private long lastDetectionAtMs = 0L;

    // Live debug state (audio thread writes; bridge thread reads on emit).
    private volatile float lastScore = 0f;
    private volatile boolean hasFirstScore = false;
    private long audioFrameCount = 0L;
    private long lastScoreEmitMs = 0L;
    private long lastRmsLogMs = 0L;

    public WakeWordModule(ReactApplicationContext reactContext) {
        super(reactContext);
        this.reactContext = reactContext;
    }

    @NonNull
    @Override
    public String getName() {
        return MODULE_NAME;
    }

    @ReactMethod
    public void start(double thresholdArg, Promise promise) {
        try {
            if (audioCapture != null && audioCapture.isRunning()) {
                Log.w(TAG, "start: already running");
                promise.resolve(true);
                return;
            }

            float t = (float) thresholdArg;
            if (Float.isNaN(t) || t <= 0f || t > 1f) {
                t = DEFAULT_THRESHOLD;
            }
            this.threshold = t;
            this.lastDetectionAtMs = 0L;
            this.lastScore = 0f;
            this.hasFirstScore = false;
            this.audioFrameCount = 0L;
            this.lastScoreEmitMs = 0L;
            this.lastRmsLogMs = 0L;

            WakeWordEngine newEngine = new WakeWordEngine();
            if (!newEngine.initialize(reactContext)) {
                promise.reject("E_INIT", "WakeWordEngine.initialize failed (check ONNX assets)");
                return;
            }
            newEngine.setCallback(new WakeWordEngine.ScoreCallback() {
                @Override
                public void onScore(float score) {
                    lastScore = score;
                    hasFirstScore = true;
                    handleScore(score);
                }
            });

            AudioCapture newCapture = new AudioCapture(reactContext, new AudioCapture.AudioFrameCallback() {
                @Override
                public void onAudioFrame(short[] frame) {
                    onAudioFrameInternal(frame);
                }
            });

            if (!newCapture.start()) {
                newEngine.release();
                promise.reject("E_AUDIO",
                        "AudioCapture.start failed — RECORD_AUDIO permission missing or mic busy");
                return;
            }

            this.engine = newEngine;
            this.audioCapture = newCapture;

            Log.d(TAG, "WakeWordModule started (threshold=" + this.threshold + ")");
            promise.resolve(true);
        } catch (Throwable t) {
            Log.e(TAG, "start failed", t);
            promise.reject("E_START", t.getMessage(), t);
        }
    }

    @ReactMethod
    public void stop(Promise promise) {
        try {
            stopInternal();
            promise.resolve(true);
        } catch (Throwable t) {
            Log.e(TAG, "stop failed", t);
            promise.reject("E_STOP", t.getMessage(), t);
        }
    }

    @ReactMethod
    public void isRunning(Promise promise) {
        promise.resolve(audioCapture != null && audioCapture.isRunning());
    }

    /**
     * Required by NativeEventEmitter on the JS side. Without these stubs
     * RN will emit warnings: "new NativeEventEmitter() was called with a
     * non-null argument without the required addListener method".
     */
    @ReactMethod
    public void addListener(String eventName) {
        // No-op. RN bookkeeps listener counts on the JS side.
    }

    @ReactMethod
    public void removeListeners(Integer count) {
        // No-op.
    }

    private void onAudioFrameInternal(short[] frame) {
        audioFrameCount++;

        // Compute RMS over the float-normalised frame.
        double sumSq = 0.0;
        for (int i = 0; i < frame.length; i++) {
            float f = frame[i] / 32768.0f;
            sumSq += f * f;
        }
        float rms = (float) Math.sqrt(sumSq / frame.length);

        // Forward to engine (may invoke score callback synchronously).
        WakeWordEngine eng = engine;
        if (eng != null) {
            eng.processAudioFrame(frame);
        }

        long now = System.currentTimeMillis();

        // Periodic RMS log every ~2s — proves the mic is alive.
        if (now - lastRmsLogMs >= 2000L) {
            lastRmsLogMs = now;
            Log.d(TAG, "audio frame=" + audioFrameCount
                    + " rms=" + rms
                    + " lastScore=" + lastScore
                    + (hasFirstScore ? "" : " (warmup)"));
        }

        // Throttled live score event for the JS UI.
        if (now - lastScoreEmitMs >= SCORE_EMIT_THROTTLE_MS) {
            lastScoreEmitMs = now;
            emitScoreEvent(lastScore, rms, hasFirstScore, now);
        }
    }

    private void emitScoreEvent(float score, float rms, boolean ready, long now) {
        if (!reactContext.hasActiveCatalystInstance()) {
            return;
        }
        WritableMap params = Arguments.createMap();
        params.putDouble("score", score);
        params.putDouble("rms", rms);
        params.putBoolean("ready", ready);
        params.putDouble("timestamp", (double) now);
        try {
            reactContext
                    .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                    .emit(EVENT_SCORE, params);
        } catch (Throwable t) {
            Log.w(TAG, "score event emit failed", t);
        }
    }

    private void handleScore(float score) {
        if (score < threshold) {
            return;
        }
        long now = System.currentTimeMillis();
        if (now - lastDetectionAtMs < COOLDOWN_MS) {
            return;
        }
        lastDetectionAtMs = now;

        if (!reactContext.hasActiveCatalystInstance()) {
            Log.w(TAG, "handleScore: no active Catalyst instance, skipping emit");
            return;
        }

        WritableMap params = Arguments.createMap();
        params.putDouble("score", score);
        params.putDouble("timestamp", (double) now);

        try {
            reactContext
                    .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                    .emit(EVENT_DETECTED, params);
            Log.i(TAG, "WakeWordDetected emitted (score=" + score + ")");
        } catch (Throwable t) {
            Log.e(TAG, "emit failed", t);
        }
    }

    private void stopInternal() {
        if (audioCapture != null) {
            try {
                audioCapture.stop();
            } catch (Throwable t) {
                Log.w(TAG, "audioCapture.stop failed", t);
            }
            audioCapture = null;
        }
        if (engine != null) {
            try {
                engine.release();
            } catch (Throwable t) {
                Log.w(TAG, "engine.release failed", t);
            }
            engine = null;
        }
        Log.d(TAG, "WakeWordModule stopped");
    }

    @Override
    public void onCatalystInstanceDestroy() {
        super.onCatalystInstanceDestroy();
        try {
            stopInternal();
        } catch (Throwable t) {
            Log.w(TAG, "cleanup on destroy failed", t);
        }
    }
}
