import Foundation
import React
import os.log

/// RN bridge module for react-native-openwakeword.
///
/// Behaviour parity with the Android `WakeWordModule`:
///  - JS-facing module name is `WakeWordModule` (remapped via the .m file)
///  - default threshold 0.05
///  - cooldown 1500 ms between WakeWordDetected emissions
///  - WakeWordScore throttled to ~10 Hz (100 ms)
///  - same payload shapes
@objc(OpenWakeWordModule)
final class OpenWakeWordModule: RCTEventEmitter {

    private static let EVENT_DETECTED = "WakeWordDetected"
    private static let EVENT_SCORE = "WakeWordScore"

    private static let DEFAULT_THRESHOLD: Float = 0.05
    private static let COOLDOWN_MS: Double = 1500
    private static let SCORE_EMIT_THROTTLE_MS: Double = 100

    private let log = OSLog(subsystem: "com.openwakeword", category: "Module")

    private var audioCapture: AudioCapture?
    private var engine: WakeWordEngine?

    private var threshold: Float = DEFAULT_THRESHOLD
    private var lastDetectionAtMs: Double = 0
    private var lastScoreEmitAtMs: Double = 0

    private var lastScore: Float = 0
    private var hasFirstScore: Bool = false
    private var hasListeners: Bool = false

    // MARK: - RCTEventEmitter

    override static func requiresMainQueueSetup() -> Bool {
        return false
    }

    override func supportedEvents() -> [String] {
        return [Self.EVENT_DETECTED, Self.EVENT_SCORE]
    }

    override func startObserving() { hasListeners = true }
    override func stopObserving() { hasListeners = false }

    // MARK: - Public API

    @objc(start:resolver:rejecter:)
    func start(threshold thresholdArg: NSNumber,
               resolver resolve: @escaping RCTPromiseResolveBlock,
               rejecter reject: @escaping RCTPromiseRejectBlock) {
        if let cap = audioCapture, cap.isRunning {
            os_log("start: already running", log: log, type: .info)
            resolve(true)
            return
        }

        var t = thresholdArg.floatValue
        if t.isNaN || t <= 0 || t > 1 {
            t = Self.DEFAULT_THRESHOLD
        }
        threshold = t
        lastDetectionAtMs = 0
        lastScoreEmitAtMs = 0
        lastScore = 0
        hasFirstScore = false

        let newEngine = WakeWordEngine()
        if !newEngine.initialize() {
            reject("E_INIT", "WakeWordEngine.initialize failed (check ONNX assets)", nil)
            return
        }
        newEngine.setCallback { [weak self] score in
            guard let self = self else { return }
            self.lastScore = score
            self.hasFirstScore = true
            self.handleScore(score)
        }

        let newCapture = AudioCapture()
        let started = newCapture.start { [weak self] frame in
            self?.onAudioFrameInternal(frame: frame)
        }

        if !started {
            newEngine.release()
            reject("E_AUDIO",
                   "AudioCapture.start failed — microphone permission missing or unavailable",
                   nil)
            return
        }

        engine = newEngine
        audioCapture = newCapture
        os_log("WakeWordModule started (threshold=%.4f)", log: log, type: .info, threshold)
        resolve(true)
    }

    @objc(stop:rejecter:)
    func stop(_ resolve: @escaping RCTPromiseResolveBlock,
              rejecter reject: @escaping RCTPromiseRejectBlock) {
        stopInternal()
        resolve(true)
    }

    @objc(isRunning:rejecter:)
    func isRunning(_ resolve: @escaping RCTPromiseResolveBlock,
                   rejecter reject: @escaping RCTPromiseRejectBlock) {
        let running = audioCapture?.isRunning ?? false
        resolve(running)
    }

    // MARK: - Audio frame -> RMS + score event

    private func onAudioFrameInternal(frame: [Int16]) {
        // RMS in [-1, 1] scale (matches Android module).
        var sumSq: Double = 0
        for s in frame {
            let f = Float(s) / 32768.0
            sumSq += Double(f * f)
        }
        let rms = Float(sqrt(sumSq / Double(frame.count)))

        engine?.processAudioFrame(frame)

        let nowMs = Date().timeIntervalSince1970 * 1000
        if nowMs - lastScoreEmitAtMs >= Self.SCORE_EMIT_THROTTLE_MS {
            lastScoreEmitAtMs = nowMs
            emitScoreEvent(score: lastScore, rms: rms,
                           ready: hasFirstScore, nowMs: nowMs)
        }
    }

    private func emitScoreEvent(score: Float, rms: Float, ready: Bool, nowMs: Double) {
        guard hasListeners else { return }
        sendEvent(withName: Self.EVENT_SCORE, body: [
            "score": Double(score),
            "rms": Double(rms),
            "ready": ready,
            "timestamp": nowMs,
        ])
    }

    private func handleScore(_ score: Float) {
        guard score >= threshold else { return }
        let nowMs = Date().timeIntervalSince1970 * 1000
        if nowMs - lastDetectionAtMs < Self.COOLDOWN_MS { return }
        lastDetectionAtMs = nowMs

        guard hasListeners else { return }
        sendEvent(withName: Self.EVENT_DETECTED, body: [
            "score": Double(score),
            "timestamp": nowMs,
        ])
        os_log("WakeWordDetected emitted (score=%.4f)", log: log, type: .info, score)
    }

    // MARK: - Lifecycle

    private func stopInternal() {
        audioCapture?.stop()
        audioCapture = nil
        engine?.release()
        engine = nil
        os_log("WakeWordModule stopped", log: log, type: .info)
    }

    override func invalidate() {
        stopInternal()
        super.invalidate()
    }
}
