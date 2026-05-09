# react-native-openwakeword

Cross-platform on-device wake-word detection for React Native using
[OpenWakeWord](https://github.com/dscripka/openWakeWord) ONNX models.

> **Status:** under active migration. Phase 1 (JS API + scaffold) is complete.
> Android (Phase 2) and iOS (Phase 3) implementations follow.

## Install

```sh
npm install react-native-openwakeword
# iOS
cd ios && pod install
```

## Quick start

```ts
import OpenWakeWord from 'react-native-openwakeword';

const unsubDetected = OpenWakeWord.onDetected(({ score, timestamp }) => {
  console.log('Hey Jarvis!', score, timestamp);
});

const unsubScore = OpenWakeWord.onScore(({ score, rms, ready }) => {
  // throttled live meter (~10 Hz)
});

await OpenWakeWord.start(0.05);
// ... later
await OpenWakeWord.stop();
unsubDetected();
unsubScore();
```

## Permissions

- **Android:** `RECORD_AUDIO` (declared in lib `AndroidManifest.xml`, requested
  at runtime by `start()`).
- **iOS:** add `NSMicrophoneUsageDescription` to your app's `Info.plist`.

## API

| Method | Returns |
| --- | --- |
| `start(threshold = 0.05)` | `Promise<boolean>` |
| `stop()` | `Promise<boolean>` |
| `isRunning()` | `Promise<boolean>` |
| `onDetected(listener)` | `() => void` (unsubscribe) |
| `onScore(listener)` | `() => void` (unsubscribe) |

Full docs land in Phase 7.

## License

MIT
