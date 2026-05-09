/**
 * Unit tests for the public JS API of react-native-openwakeword.
 *
 * Native-side numerics (cooldown, threshold validation, score throttling) are
 * exercised by the parity harness in tools/parity/, since they live inside
 * the Java / Swift modules. Here we pin the JS surface contract:
 *   - default threshold is 0.05
 *   - thresholds are forwarded to the native side as numbers
 *   - permission denial on Android rejects start()
 *   - lifecycle methods resolve through the native module
 *   - listeners subscribe / unsubscribe correctly
 *   - linking error fires when neither TurboModule nor classic bridge is present
 */

/**
 * Each test re-requires the lib AND the RN mock so that mock state and the
 * lib's module-level evaluation are paired correctly. Without re-requiring
 * the mock here, `jest.resetModules()` would orphan the test's reference to
 * `NativeModules` while the freshly-loaded lib uses a different object.
 */
function loadLib() {
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const rn = require('./__mocks__/react-native');
  rn.__resetReactNativeMock();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const OWW = require('../src/index');
  return { OWW, ...rn };
}

describe('react-native-openwakeword JS API', () => {
  describe('start()', () => {
    it('uses default threshold 0.05 when no argument is passed', async () => {
      const { OWW, NativeModules } = loadLib();
      await OWW.start();
      expect(NativeModules.WakeWordModule.start).toHaveBeenCalledWith(0.05);
    });

    it('passes the user threshold through to native', async () => {
      const { OWW, NativeModules } = loadLib();
      await OWW.start(0.3);
      expect(NativeModules.WakeWordModule.start).toHaveBeenCalledWith(0.3);
    });

    it('requests RECORD_AUDIO on Android before starting', async () => {
      const { OWW, PermissionsAndroid, Platform } = loadLib();
      Platform.OS = 'android';
      await OWW.start();
      expect(PermissionsAndroid.request).toHaveBeenCalledWith(
        PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
        expect.objectContaining({ title: expect.any(String) }),
      );
    });

    it('rejects when Android permission is denied', async () => {
      const { OWW, NativeModules, PermissionsAndroid, Platform } = loadLib();
      Platform.OS = 'android';
      (PermissionsAndroid.request as jest.Mock).mockResolvedValueOnce('denied');
      await expect(OWW.start()).rejects.toThrow('RECORD_AUDIO permission denied');
      expect(NativeModules.WakeWordModule.start).not.toHaveBeenCalled();
    });

    it('skips runtime permission request on iOS (delegated to OS prompt)', async () => {
      const { OWW, NativeModules, PermissionsAndroid, Platform } = loadLib();
      Platform.OS = 'ios';
      await OWW.start();
      expect(PermissionsAndroid.request).not.toHaveBeenCalled();
      expect(NativeModules.WakeWordModule.start).toHaveBeenCalled();
    });
  });

  describe('stop() / isRunning()', () => {
    it('forwards stop to native', async () => {
      const { OWW, NativeModules } = loadLib();
      await OWW.stop();
      expect(NativeModules.WakeWordModule.stop).toHaveBeenCalledTimes(1);
    });

    it('returns the native isRunning value', async () => {
      const { OWW, NativeModules } = loadLib();
      (NativeModules.WakeWordModule.isRunning as jest.Mock).mockResolvedValueOnce(true);
      await expect(OWW.isRunning()).resolves.toBe(true);

      (NativeModules.WakeWordModule.isRunning as jest.Mock).mockResolvedValueOnce(false);
      await expect(OWW.isRunning()).resolves.toBe(false);
    });
  });

  describe('listeners', () => {
    it('onDetected receives the WakeWordDetected event payload', () => {
      const { OWW, __emit } = loadLib();
      const listener = jest.fn();
      const unsub = OWW.onDetected(listener);

      __emit('WakeWordDetected', { score: 0.42, timestamp: 1234 });
      expect(listener).toHaveBeenCalledWith({ score: 0.42, timestamp: 1234 });

      unsub();
      __emit('WakeWordDetected', { score: 0.7, timestamp: 5678 });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('onScore receives the throttled score event payload', () => {
      const { OWW, __emit } = loadLib();
      const listener = jest.fn();
      const unsub = OWW.onScore(listener);

      __emit('WakeWordScore', {
        score: 0.001, rms: 0.05, ready: true, timestamp: 999,
      });
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ score: 0.001, rms: 0.05, ready: true }),
      );

      unsub();
      __emit('WakeWordScore', { score: 0.5, rms: 0.1, ready: true, timestamp: 1000 });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('multiple subscribers all receive the event', () => {
      const { OWW, __emit } = loadLib();
      const a = jest.fn();
      const b = jest.fn();
      OWW.onDetected(a);
      OWW.onDetected(b);

      __emit('WakeWordDetected', { score: 0.5, timestamp: 1 });
      expect(a).toHaveBeenCalledTimes(1);
      expect(b).toHaveBeenCalledTimes(1);
    });
  });

  describe('TurboModule resolution', () => {
    it('prefers a TurboModule when available', async () => {
      jest.resetModules();
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const rn = require('./__mocks__/react-native');
      rn.__resetReactNativeMock();

      const turboStart = jest.fn().mockResolvedValue(true);
      (rn.TurboModuleRegistry.get as jest.Mock).mockReturnValue({
        start: turboStart,
        stop: jest.fn().mockResolvedValue(true),
        isRunning: jest.fn().mockResolvedValue(false),
        addListener: jest.fn(),
        removeListeners: jest.fn(),
      });

      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const OWW = require('../src/index');
      await OWW.start(0.2);

      expect(turboStart).toHaveBeenCalledWith(0.2);
      expect(rn.NativeModules.WakeWordModule.start).not.toHaveBeenCalled();
    });
  });

  describe('linking error', () => {
    it('throws a clear error when the native module is not registered', async () => {
      jest.resetModules();
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const rn = require('./__mocks__/react-native');
      rn.__resetReactNativeMock();
      // Wipe both lookups before the lib evaluates.
      (rn.TurboModuleRegistry.get as jest.Mock).mockReturnValue(null);
      delete rn.NativeModules.WakeWordModule;

      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const OWW = require('../src/index');
      await expect(OWW.start()).rejects.toThrow(/doesn't seem to be linked/);
    });
  });
});
