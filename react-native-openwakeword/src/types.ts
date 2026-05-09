/**
 * Public types for react-native-openwakeword.
 */

/** Emitted when the wake-word score crosses the configured threshold. */
export interface WakeWordEvent {
  /** Sigmoid score from the wake-word ONNX model, in [0, 1]. */
  score: number;
  /** Wall-clock millis at native side when detection fired. */
  timestamp: number;
}

/** Throttled live diagnostic event (~10 Hz) emitted while listening. */
export interface WakeWordScoreEvent {
  /** Latest wake-word model output. 0 during warmup. */
  score: number;
  /** RMS of the latest 80 ms audio frame, in [-1, 1] scale. */
  rms: number;
  /** True once the pipeline has produced its first real wake-word score. */
  ready: boolean;
  timestamp: number;
}

export type WakeWordListener = (event: WakeWordEvent) => void;
export type WakeWordScoreListener = (event: WakeWordScoreEvent) => void;
