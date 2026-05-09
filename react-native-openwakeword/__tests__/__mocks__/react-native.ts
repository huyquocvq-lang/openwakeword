/**
 * Minimal mock of `react-native` for unit tests.
 *
 * Tests import the real lib source from ../../src and the lib's
 * `import ... from 'react-native'` calls are routed here via
 * `moduleNameMapper` in jest.config.js.
 */

type Listener = (event: any) => void;

const eventListeners = new Map<string, Listener[]>();

export function __resetReactNativeMock() {
  eventListeners.clear();
  (PermissionsAndroid.request as jest.Mock).mockReset();
  (PermissionsAndroid.request as jest.Mock).mockResolvedValue('granted');
  Object.values(NativeModules.WakeWordModule).forEach((fn) => {
    if (typeof fn === 'function' && (fn as any).mockReset) {
      (fn as jest.Mock).mockReset();
    }
  });
  // Re-establish default resolvers
  (NativeModules.WakeWordModule.start as jest.Mock).mockResolvedValue(true);
  (NativeModules.WakeWordModule.stop as jest.Mock).mockResolvedValue(true);
  (NativeModules.WakeWordModule.isRunning as jest.Mock).mockResolvedValue(false);
  (TurboModuleRegistry.get as jest.Mock).mockReset();
  (TurboModuleRegistry.get as jest.Mock).mockReturnValue(null);
  (Platform as any).OS = 'android';
}

export function __emit(eventName: string, payload: any) {
  const listeners = eventListeners.get(eventName);
  if (listeners) {
    listeners.forEach((l) => l(payload));
  }
}

export const Platform = {
  OS: 'android' as 'android' | 'ios',
  select: <T,>(spec: { ios?: T; android?: T; default?: T }): T | undefined => {
    if (Platform.OS === 'ios') return spec.ios ?? spec.default;
    return spec.android ?? spec.default;
  },
};

export const PermissionsAndroid = {
  PERMISSIONS: {
    RECORD_AUDIO: 'android.permission.RECORD_AUDIO',
  },
  RESULTS: {
    GRANTED: 'granted',
    DENIED: 'denied',
    NEVER_ASK_AGAIN: 'never_ask_again',
  },
  request: jest.fn().mockResolvedValue('granted'),
};

export const NativeModules = {
  WakeWordModule: {
    start: jest.fn().mockResolvedValue(true),
    stop: jest.fn().mockResolvedValue(true),
    isRunning: jest.fn().mockResolvedValue(false),
    addListener: jest.fn(),
    removeListeners: jest.fn(),
  },
};

export const TurboModuleRegistry = {
  get: jest.fn().mockReturnValue(null),
  getEnforcing: jest.fn(),
};

// Compatibility shim — types-only import in lib code, no runtime usage.
export interface TurboModule {}

export class NativeEventEmitter {
  constructor(_module?: any) {}
  addListener = jest.fn((eventName: string, listener: Listener) => {
    const list = eventListeners.get(eventName) ?? [];
    list.push(listener);
    eventListeners.set(eventName, list);
    return {
      remove: jest.fn(() => {
        const cur = eventListeners.get(eventName) ?? [];
        eventListeners.set(eventName, cur.filter((l) => l !== listener));
      }),
    };
  });
  removeAllListeners = jest.fn();
}
