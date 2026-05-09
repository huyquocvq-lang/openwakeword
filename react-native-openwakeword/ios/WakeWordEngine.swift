import Foundation
import onnxruntime_objc
import os.log

/// OpenWakeWord 3-stage inference pipeline (iOS).
///
///   PCM (16 kHz, int16) -> Mel spectrogram -> Embedding -> Wake-word score
///
/// Numerical parity with Android `WakeWordEngine.java`:
///   - Audio scaled by 1/32768 to [-1, 1] float
///   - Mel post-norm: (x / 10) + 2
///   - Mel window 76, embedding dim 96, wake-word window 16
///   - One embedding per audio chunk; one wake-word inference per audio chunk
///   - Dynamic input/output names via session.inputNames / outputNames
final class WakeWordEngine {

    // MARK: - Constants
    static let melBins = 32
    static let embeddingWindow = 76
    static let embeddingDim = 96
    static let wakewordWindow = 16

    typealias ScoreCallback = (Float) -> Void

    private let log = OSLog(subsystem: "com.openwakeword", category: "Engine")

    private var env: ORTEnv?
    private var melSession: ORTSession?
    private var embeddingSession: ORTSession?
    private var wakewordSession: ORTSession?

    private var melInputName: String = ""
    private var melOutputName: String = ""
    private var embeddingInputName: String = ""
    private var embeddingOutputName: String = ""
    private var wakewordInputName: String = ""
    private var wakewordOutputName: String = ""

    private var melBuffer: [[Float]] = []
    private var embeddingBuffer: [[Float]] = []

    private var initialized = false
    private var callback: ScoreCallback?

    // Diagnostics
    private var melInferenceCount = 0
    private var embeddingInferenceCount = 0
    private var wakewordInferenceCount = 0
    private var scoreSum: Float = 0
    private var scoreMax: Float = 0
    private var scoreSampleCount = 0

    private let lock = NSLock()

    // MARK: - Lifecycle

    func initialize() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if initialized { return true }

        do {
            env = try ORTEnv(loggingLevel: .warning)

            let opts = try ORTSessionOptions()
            try opts.setIntraOpNumThreads(1)
            try opts.setGraphOptimizationLevel(.basic)

            guard let melPath = Self.modelPath(name: "melspectrogram") else {
                os_log("Missing melspectrogram.onnx", log: log, type: .error)
                return false
            }
            guard let embPath = Self.modelPath(name: "embedding_model") else {
                os_log("Missing embedding_model.onnx", log: log, type: .error)
                return false
            }
            guard let wwPath = Self.modelPath(name: "hey_jarvis_v0.1") else {
                os_log("Missing hey_jarvis_v0.1.onnx", log: log, type: .error)
                return false
            }

            melSession = try ORTSession(env: env!, modelPath: melPath, sessionOptions: opts)
            embeddingSession = try ORTSession(env: env!, modelPath: embPath, sessionOptions: opts)
            wakewordSession = try ORTSession(env: env!, modelPath: wwPath, sessionOptions: opts)

            // Dynamic IO names — model files use unusual identifiers
            // (e.g. "onnx::Flatten_0", "39") so we never hard-code them.
            melInputName = try melSession!.inputNames().first ?? "input"
            melOutputName = try melSession!.outputNames().first ?? "output"
            embeddingInputName = try embeddingSession!.inputNames().first ?? "input_1"
            embeddingOutputName = try embeddingSession!.outputNames().first ?? "conv2d_19"
            wakewordInputName = try wakewordSession!.inputNames().first ?? "onnx::Flatten_0"
            wakewordOutputName = try wakewordSession!.outputNames().first ?? "39"

            os_log("Engine initialized: mel.in=%{public}@, emb.in=%{public}@, ww.in=%{public}@",
                   log: log, type: .info,
                   melInputName, embeddingInputName, wakewordInputName)

            initialized = true
            return true
        } catch {
            os_log("initialize failed: %{public}@",
                   log: log, type: .error, error.localizedDescription)
            releaseInternal()
            return false
        }
    }

    func setCallback(_ cb: @escaping ScoreCallback) {
        lock.lock(); defer { lock.unlock() }
        callback = cb
    }

    func release() {
        lock.lock(); defer { lock.unlock() }
        releaseInternal()
    }

    private func releaseInternal() {
        initialized = false
        wakewordSession = nil
        embeddingSession = nil
        melSession = nil
        env = nil
        melBuffer.removeAll(keepingCapacity: false)
        embeddingBuffer.removeAll(keepingCapacity: false)
        melInferenceCount = 0
        embeddingInferenceCount = 0
        wakewordInferenceCount = 0
        scoreSum = 0
        scoreMax = 0
        scoreSampleCount = 0
        os_log("Engine released", log: log, type: .info)
    }

    // MARK: - Pipeline

    /// Feed a single 1280-sample (80 ms) audio frame. Stages 1..3 run
    /// sequentially; the score callback fires once per call after warmup.
    func processAudioFrame(_ pcm: [Int16]) {
        lock.lock(); defer { lock.unlock() }
        guard initialized else { return }

        do {
            // Stage 1: mel
            let newMelFrames = try runMelModel(pcm: pcm)
            for mf in newMelFrames {
                melBuffer.append(mf)
            }
            // Cap mel buffer at exactly the embedding window — we always
            // feed the latest 76 frames to the embedding model.
            if melBuffer.count > Self.embeddingWindow {
                melBuffer.removeFirst(melBuffer.count - Self.embeddingWindow)
            }
            if melBuffer.count < Self.embeddingWindow { return }

            // Stage 2: embedding
            let embedding = try runEmbeddingModel(mels: melBuffer)
            embeddingBuffer.append(embedding)
            if embeddingBuffer.count > Self.wakewordWindow {
                embeddingBuffer.removeFirst(embeddingBuffer.count - Self.wakewordWindow)
            }
            if embeddingBuffer.count < Self.wakewordWindow { return }

            // Stage 3: wake-word
            let score = try runWakewordModel(embeddings: embeddingBuffer)

            // Diagnostics
            scoreSum += score
            if score > scoreMax { scoreMax = score }
            scoreSampleCount += 1
            if scoreSampleCount >= 62 {
                os_log("Score stats over %d samples: avg=%.4f, max=%.4f",
                       log: log, type: .debug,
                       scoreSampleCount, scoreSum / Float(scoreSampleCount), scoreMax)
                scoreSum = 0; scoreMax = 0; scoreSampleCount = 0
            }

            callback?(score)
        } catch {
            os_log("processAudioFrame failed: %{public}@",
                   log: log, type: .error, error.localizedDescription)
        }
    }

    // MARK: - Stages

    private func runMelModel(pcm: [Int16]) throws -> [[Float]] {
        let n = pcm.count
        var floats = [Float](repeating: 0, count: n)
        for i in 0..<n {
            floats[i] = Float(pcm[i]) / 32768.0
        }

        let inputData = NSMutableData(bytes: floats, length: n * MemoryLayout<Float>.size)
        let inputShape: [NSNumber] = [1, NSNumber(value: n)]
        let inputTensor = try ORTValue(
            tensorData: inputData,
            elementType: .float,
            shape: inputShape
        )

        let outputs = try melSession!.run(
            withInputs: [melInputName: inputTensor],
            outputNames: [melOutputName],
            runOptions: nil
        )

        guard let out = outputs[melOutputName] else {
            throw NSError(domain: "WakeWordEngine", code: 1, userInfo: [NSLocalizedDescriptionKey: "Mel output missing"])
        }

        // Output shape: [1, 1, time, 32]. Time is dim 2.
        let info = try out.tensorTypeAndShapeInfo()
        let shape = info.shape
        guard shape.count == 4 else {
            throw NSError(domain: "WakeWordEngine", code: 2,
                          userInfo: [NSLocalizedDescriptionKey: "Unexpected mel shape: \(shape)"])
        }
        let time = shape[2].intValue
        let bins = shape[3].intValue

        if melInferenceCount == 0 {
            os_log("Mel output shape: [%d, %d, %d, %d]",
                   log: log, type: .info,
                   shape[0].intValue, shape[1].intValue, time, bins)
        }
        melInferenceCount += 1

        let raw = try out.tensorData() as Data
        var frames = [[Float]](repeating: [Float](repeating: 0, count: bins), count: time)

        raw.withUnsafeBytes { rawBuffer in
            guard let ptr = rawBuffer.bindMemory(to: Float.self).baseAddress else { return }
            // Layout [1][1][time][bins] is row-major; flat index = t*bins + j.
            for t in 0..<time {
                for j in 0..<bins {
                    frames[t][j] = ptr[t * bins + j] / 10.0 + 2.0
                }
            }
        }

        return frames
    }

    private func runEmbeddingModel(mels: [[Float]]) throws -> [Float] {
        let window = Self.embeddingWindow
        let bins = Self.melBins

        let skip = mels.count - window
        var flat = [Float](repeating: 0, count: 1 * window * bins * 1)
        for t in 0..<window {
            let mf = mels[skip + t]
            for j in 0..<bins {
                // [batch=0][t][j][channel=0] flat = t*bins + j
                flat[t * bins + j] = mf[j]
            }
        }

        let inputData = NSMutableData(bytes: flat, length: flat.count * MemoryLayout<Float>.size)
        let inputShape: [NSNumber] = [1, NSNumber(value: window),
                                      NSNumber(value: bins), 1]
        let inputTensor = try ORTValue(
            tensorData: inputData,
            elementType: .float,
            shape: inputShape
        )

        let outputs = try embeddingSession!.run(
            withInputs: [embeddingInputName: inputTensor],
            outputNames: [embeddingOutputName],
            runOptions: nil
        )

        guard let out = outputs[embeddingOutputName] else {
            throw NSError(domain: "WakeWordEngine", code: 3,
                          userInfo: [NSLocalizedDescriptionKey: "Embedding output missing"])
        }

        // Output: [1, 1, 1, 96] — flatten and take 96.
        let raw = try out.tensorData() as Data
        var emb = [Float](repeating: 0, count: Self.embeddingDim)
        raw.withUnsafeBytes { buf in
            guard let p = buf.bindMemory(to: Float.self).baseAddress else { return }
            for j in 0..<Self.embeddingDim { emb[j] = p[j] }
        }
        embeddingInferenceCount += 1
        return emb
    }

    private func runWakewordModel(embeddings: [[Float]]) throws -> Float {
        let window = Self.wakewordWindow
        let dim = Self.embeddingDim

        let skip = embeddings.count - window
        var flat = [Float](repeating: 0, count: window * dim)
        for t in 0..<window {
            let e = embeddings[skip + t]
            for j in 0..<dim {
                flat[t * dim + j] = e[j]
            }
        }

        let inputData = NSMutableData(bytes: flat, length: flat.count * MemoryLayout<Float>.size)
        let inputShape: [NSNumber] = [1, NSNumber(value: window), NSNumber(value: dim)]
        let inputTensor = try ORTValue(
            tensorData: inputData,
            elementType: .float,
            shape: inputShape
        )

        let outputs = try wakewordSession!.run(
            withInputs: [wakewordInputName: inputTensor],
            outputNames: [wakewordOutputName],
            runOptions: nil
        )

        guard let out = outputs[wakewordOutputName] else {
            throw NSError(domain: "WakeWordEngine", code: 4,
                          userInfo: [NSLocalizedDescriptionKey: "Wakeword output missing"])
        }

        let raw = try out.tensorData() as Data
        let score = raw.withUnsafeBytes { buf -> Float in
            guard let p = buf.bindMemory(to: Float.self).baseAddress else { return 0 }
            return p.pointee
        }
        wakewordInferenceCount += 1
        return score
    }

    // MARK: - Resource lookup

    /// Looks up a model file shipped via the `OpenWakeWordModels` resource
    /// bundle (CocoaPods `resource_bundles`). Falls back to any bundle that
    /// contains the resource (handles `use_frameworks!` static/dynamic).
    private static func modelPath(name: String) -> String? {
        // 1) Pod resource_bundles → OpenWakeWordModels.bundle inside main app bundle
        if let bundleURL = Bundle.main.url(forResource: "OpenWakeWordModels", withExtension: "bundle"),
           let bundle = Bundle(url: bundleURL),
           let path = bundle.path(forResource: name, ofType: "onnx") {
            return path
        }

        // 2) Class bundle (dynamic frameworks)
        let classBundle = Bundle(for: WakeWordEngine.self)
        if let path = classBundle.path(forResource: name, ofType: "onnx") {
            return path
        }
        if let bundleURL = classBundle.url(forResource: "OpenWakeWordModels", withExtension: "bundle"),
           let bundle = Bundle(url: bundleURL),
           let path = bundle.path(forResource: name, ofType: "onnx") {
            return path
        }

        // 3) Main bundle (static lib + manual copy fallback)
        if let path = Bundle.main.path(forResource: name, ofType: "onnx") {
            return path
        }

        return nil
    }
}
