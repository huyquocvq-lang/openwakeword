/**
 * TurboModule codegen spec for react-native-openwakeword.
 *
 * Drives RN's codegen pipeline to emit the platform-specific
 * `RNOpenWakeWordSpec` interface (Java) / `<Name>SpecJSI.h` (iOS), enabling a
 * future migration of the native modules to the New Architecture.
 *
 * Phase-5 status (incremental): the Android Java and iOS Swift modules still
 * extend the legacy bridge bases (`ReactContextBaseJavaModule`,
 * `RCTEventEmitter`). This file exists so that:
 *   - codegen runs cleanly during the build,
 *   - the JS layer routes calls through `TurboModuleRegistry.get(...)` first
 *     so a New-Architecture-enabled host picks up the TurboModule version
 *     once it lands without changing public API,
 *   - the existing classic bridge implementation keeps working in old-arch
 *     builds via the `NativeModules` fallback.
 *
 * TODO: When migrating native code:
 *   - Android: change `WakeWordModule` to extend `RNOpenWakeWordSpec`
 *     (codegen-generated) and register via `TurboReactPackage`.
 *   - iOS: implement the codegen-generated `*SpecJSI` C++ class and create a
 *     `RCTTurboModuleRegistry` provider.
 *   - Update this comment when complete.
 */

import type { TurboModule } from 'react-native';
import { NativeModules, TurboModuleRegistry } from 'react-native';

export interface Spec extends TurboModule {
  start(threshold: number): Promise<boolean>;
  stop(): Promise<boolean>;
  isRunning(): Promise<boolean>;
  // Required for NativeEventEmitter; both legacy bridge and TurboModule
  // implementations expose these as no-ops.
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

// Resolve the native module:
//  1. New Architecture: TurboModuleRegistry returns the codegen-bound module.
//  2. Old Architecture: TurboModuleRegistry.get returns null; we fall back
//     to NativeModules.WakeWordModule (the legacy bridge module).
const turboModule = TurboModuleRegistry.get<Spec>('WakeWordModule');
const legacyModule = NativeModules.WakeWordModule as unknown as Spec | undefined;

const native: Spec | null = turboModule ?? legacyModule ?? null;

export default native;
