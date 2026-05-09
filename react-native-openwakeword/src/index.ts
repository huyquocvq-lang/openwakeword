/**
 * react-native-openwakeword
 *
 * Cross-platform wake-word detection on top of OpenWakeWord ONNX models.
 *
 * Public API (stable):
 *   start(threshold?: number): Promise<boolean>
 *   stop(): Promise<boolean>
 *   isRunning(): Promise<boolean>
 *   onDetected(listener): unsubscribe fn
 *   onScore(listener): unsubscribe fn
 *
 * Events emitted by the native side:
 *   "WakeWordDetected" -> { score, timestamp }
 *   "WakeWordScore"    -> { score, rms, ready, timestamp }   // throttled to ~10 Hz
 */

import {
  NativeEventEmitter,
  NativeModules,
  PermissionsAndroid,
  Platform,
} from 'react-native';

import OpenWakeWordSpec from './NativeOpenWakeWord';
import type {
  WakeWordEvent,
  WakeWordListener,
  WakeWordScoreEvent,
  WakeWordScoreListener,
} from './types';

export type {
  WakeWordEvent,
  WakeWordListener,
  WakeWordScoreEvent,
  WakeWordScoreListener,
};

const LINKING_ERROR =
  `The package 'react-native-openwakeword' doesn't seem to be linked. Make sure: \n\n` +
  Platform.select({
    ios: "- Run 'pod install' inside ios/\n",
    default: '',
  }) +
  '- Rebuild the app after installing the package\n' +
  '- You are not using Expo Go\n';

// `OpenWakeWordSpec` is null only when neither the TurboModule nor the
// classic bridge module is registered — i.e. the package is not linked.
// In that case every public-API call surfaces a clear error.
const NativeModule = (OpenWakeWordSpec ??
  new Proxy(
    {},
    {
      get() {
        throw new Error(LINKING_ERROR);
      },
    },
  )) as NonNullable<typeof OpenWakeWordSpec>;

const EVENT_DETECTED = 'WakeWordDetected';
const EVENT_SCORE = 'WakeWordScore';

const DEFAULT_THRESHOLD = 0.05;

// NativeEventEmitter still uses the legacy `NativeModules` lookup since the
// emitter on iOS expects an instance with `addListener` / `removeListeners`
// at construction time. This works for both bridges because both expose the
// same module name.
const emitter = NativeModules.WakeWordModule
  ? new NativeEventEmitter(NativeModules.WakeWordModule)
  : null;

async function requestMicPermission(): Promise<boolean> {
  if (Platform.OS === 'android') {
    const granted = await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
      {
        title: 'Microphone permission',
        message: 'This app needs microphone access to detect the wake word.',
        buttonPositive: 'OK',
        buttonNegative: 'Cancel',
      },
    );
    return granted === PermissionsAndroid.RESULTS.GRANTED;
  }
  // iOS: NSMicrophoneUsageDescription handled at OS prompt level when the
  // engine starts AVAudioEngine. We return true here and let the native
  // start() reject if the user denies the prompt.
  return true;
}

/**
 * Start the wake-word pipeline. Requests RECORD_AUDIO at runtime on Android.
 *
 * @param threshold Score threshold (0, 1] for emitting WakeWordDetected.
 *                  Defaults to 0.05, matching the reference Android pipeline
 *                  where typical openwakeword scores peak at 0.1–0.5.
 */
export async function start(
  threshold: number = DEFAULT_THRESHOLD,
): Promise<boolean> {
  const ok = await requestMicPermission();
  if (!ok) {
    throw new Error('RECORD_AUDIO permission denied');
  }
  return NativeModule.start(threshold);
}

export function stop(): Promise<boolean> {
  return NativeModule.stop();
}

export function isRunning(): Promise<boolean> {
  return NativeModule.isRunning();
}

/**
 * Subscribe to wake-word detections. Returns an unsubscribe function.
 */
export function onDetected(listener: WakeWordListener): () => void {
  if (!emitter) {
    return () => {};
  }
  const sub = emitter.addListener(EVENT_DETECTED, (event: WakeWordEvent) => {
    listener(event);
  });
  return () => sub.remove();
}

/**
 * Subscribe to throttled live score events (~10 Hz). Useful for live UI
 * meters and debugging. Returns an unsubscribe function.
 */
export function onScore(listener: WakeWordScoreListener): () => void {
  if (!emitter) {
    return () => {};
  }
  const sub = emitter.addListener(EVENT_SCORE, (event: WakeWordScoreEvent) => {
    listener(event);
  });
  return () => sub.remove();
}

/**
 * Convenience default export so consumers can `import OWW from
 * 'react-native-openwakeword'`.
 */
const OpenWakeWord = {
  start,
  stop,
  isRunning,
  onDetected,
  onScore,
};

export default OpenWakeWord;
