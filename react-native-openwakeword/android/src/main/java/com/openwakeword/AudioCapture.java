package com.openwakeword;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Process;
import android.util.Log;

/**
 * Captures 16 kHz / 16-bit / mono PCM audio from the device microphone and
 * delivers fixed-size frames (1280 samples = 80 ms) to a callback on a
 * dedicated audio thread.
 *
 * Design notes:
 * - Frames are copied (System.arraycopy) before being handed to the callback,
 *   so the consumer can hold the buffer beyond the callback without races.
 * - start() / stop() are synchronized to make the lifecycle safe to call from
 *   the JS thread (via the React Native module).
 */
public class AudioCapture {

    private static final String TAG = "WakeWord";

    public static final int SAMPLE_RATE = 16000;
    public static final int FRAME_SIZE = 1280; // 80 ms @ 16 kHz

    private static final int CHANNEL = AudioFormat.CHANNEL_IN_MONO;
    private static final int ENCODING = AudioFormat.ENCODING_PCM_16BIT;

    public interface AudioFrameCallback {
        void onAudioFrame(short[] frame);
    }

    private final Context context;
    private final AudioFrameCallback callback;

    private AudioRecord audioRecord;
    private Thread captureThread;
    private volatile boolean isRunning = false;

    public AudioCapture(Context context, AudioFrameCallback callback) {
        this.context = context.getApplicationContext();
        this.callback = callback;
    }

    public synchronized boolean start() {
        if (isRunning) {
            Log.w(TAG, "AudioCapture.start: already running");
            return true;
        }

        if (!hasRecordPermission()) {
            Log.e(TAG, "AudioCapture.start: RECORD_AUDIO permission not granted");
            return false;
        }

        int minBufferSize = AudioRecord.getMinBufferSize(SAMPLE_RATE, CHANNEL, ENCODING);
        if (minBufferSize == AudioRecord.ERROR || minBufferSize == AudioRecord.ERROR_BAD_VALUE) {
            Log.e(TAG, "AudioCapture.start: invalid min buffer size = " + minBufferSize);
            return false;
        }

        // Use a buffer at least 4x the frame size (in bytes) to smooth jitter.
        int bufferSizeBytes = Math.max(minBufferSize, FRAME_SIZE * 2 * 4);

        // Use AudioSource.MIC — this matches the reference Android-only
        // OpenWakeWord implementation that is known to work. Do NOT touch
        // AGC / NS / AEC effects: the reference relies on whatever the
        // platform applies by default for MIC, and the wake-word + mel
        // models are robust enough to that processing chain.
        int audioSource = MediaRecorder.AudioSource.MIC;
        try {
            audioRecord = new AudioRecord(
                    audioSource,
                    SAMPLE_RATE,
                    CHANNEL,
                    ENCODING,
                    bufferSizeBytes
            );
        } catch (IllegalArgumentException e) {
            Log.e(TAG, "AudioRecord constructor failed", e);
            return false;
        }

        if (audioRecord.getState() != AudioRecord.STATE_INITIALIZED) {
            Log.e(TAG, "AudioRecord not initialized (state=" + audioRecord.getState() + ")");
            audioRecord.release();
            audioRecord = null;
            return false;
        }

        Log.d(TAG, "AudioRecord initialized: source=" + audioSource
                + ", sampleRate=" + SAMPLE_RATE
                + ", frameSize=" + FRAME_SIZE
                + ", bufferSizeBytes=" + bufferSizeBytes);

        try {
            audioRecord.startRecording();
        } catch (IllegalStateException e) {
            Log.e(TAG, "AudioRecord.startRecording failed", e);
            audioRecord.release();
            audioRecord = null;
            return false;
        }

        if (audioRecord.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
            Log.e(TAG, "AudioRecord not in RECORDING state after startRecording");
            audioRecord.release();
            audioRecord = null;
            return false;
        }

        isRunning = true;
        captureThread = new Thread(new CaptureRunnable(), "WakeWord-AudioCapture");
        captureThread.start();

        Log.d(TAG, "AudioCapture started");
        return true;
    }

    public synchronized void stop() {
        if (!isRunning) {
            return;
        }
        isRunning = false;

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
            } catch (IllegalStateException e) {
                Log.w(TAG, "AudioRecord.stop failed", e);
            }
            audioRecord.release();
            audioRecord = null;
        }

        Log.d(TAG, "AudioCapture stopped");
    }

    public boolean isRunning() {
        return isRunning;
    }

    private boolean hasRecordPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            // Permission granted at install time on API < 23.
            return true;
        }
        return context.checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
    }

    private class CaptureRunnable implements Runnable {
        @Override
        public void run() {
            Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO);
            short[] readBuffer = new short[FRAME_SIZE];

            while (isRunning) {
                int total = 0;
                while (total < FRAME_SIZE && isRunning) {
                    int read = audioRecord.read(readBuffer, total, FRAME_SIZE - total);
                    if (read < 0) {
                        Log.e(TAG, "AudioRecord.read error: " + read);
                        return;
                    }
                    total += read;
                }
                if (!isRunning) {
                    break;
                }

                // Copy before handing off so the consumer can hold the buffer
                // safely beyond the callback.
                short[] frame = new short[FRAME_SIZE];
                System.arraycopy(readBuffer, 0, frame, 0, FRAME_SIZE);

                try {
                    callback.onAudioFrame(frame);
                } catch (Throwable t) {
                    Log.e(TAG, "Audio frame callback threw", t);
                }
            }
        }
    }
}
