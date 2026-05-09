import Foundation
import AVFoundation
import os.log

/// Captures audio from the device microphone, converts it to 16 kHz / mono /
/// int16 PCM, and delivers fixed-size 1280-sample (80 ms) frames to a
/// callback on a serial dispatch queue.
///
/// Mirrors the Android `AudioCapture` so the wake-word pipeline downstream is
/// fed identically on both platforms.
final class AudioCapture {

    static let sampleRate: Double = 16000
    static let frameSize: Int = 1280     // 80 ms @ 16 kHz

    typealias FrameCallback = ([Int16]) -> Void

    private let log = OSLog(subsystem: "com.openwakeword", category: "AudioCapture")
    private let engine = AVAudioEngine()
    private let processingQueue = DispatchQueue(label: "com.openwakeword.audio.processing")

    private var converter: AVAudioConverter?
    private var inputFormat: AVAudioFormat?
    private var outputFormat: AVAudioFormat?
    private var pendingSamples: [Int16] = []
    private var callback: FrameCallback?
    private var running: Bool = false

    var isRunning: Bool {
        return running && engine.isRunning
    }

    /// Configures AVAudioSession, builds the converter, installs the input
    /// tap and starts the engine. Returns false on any setup failure.
    func start(callback: @escaping FrameCallback) -> Bool {
        if running {
            os_log("start: already running", log: log, type: .info)
            return true
        }

        // Configure the audio session for recording. `.measurement` mode
        // disables most of the platform's voice-processing chain so the
        // mel/wake-word features we feed to ONNX match training.
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.record, mode: .measurement, options: [])
            try session.setPreferredSampleRate(AudioCapture.sampleRate)
            try session.setActive(true, options: [])
        } catch {
            os_log("AVAudioSession configuration failed: %{public}@",
                   log: log, type: .error, error.localizedDescription)
            return false
        }

        let inputNode = engine.inputNode
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0 else {
            os_log("Input format has zero sample rate (mic not available?)",
                   log: log, type: .error)
            return false
        }

        guard let outputFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: AudioCapture.sampleRate,
            channels: 1,
            interleaved: true
        ) else {
            os_log("Failed to build target format", log: log, type: .error)
            return false
        }

        guard let converter = AVAudioConverter(from: inputFormat, to: outputFormat) else {
            os_log("Failed to create AVAudioConverter from %{public}@ to %{public}@",
                   log: log, type: .error,
                   "\(inputFormat)", "\(outputFormat)")
            return false
        }

        self.inputFormat = inputFormat
        self.outputFormat = outputFormat
        self.converter = converter
        self.callback = callback
        self.pendingSamples.removeAll(keepingCapacity: true)

        // Tap buffer size is best-effort; iOS may pick a different value.
        // We accumulate downstream so any size works.
        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 4096, format: inputFormat) { [weak self] buffer, _ in
            self?.handleInputBuffer(buffer)
        }

        engine.prepare()
        do {
            try engine.start()
        } catch {
            os_log("AVAudioEngine.start failed: %{public}@",
                   log: log, type: .error, error.localizedDescription)
            inputNode.removeTap(onBus: 0)
            return false
        }

        running = true
        os_log("AudioCapture started: input=%{public}@, output=%{public}@",
               log: log, type: .info,
               "\(inputFormat)", "\(outputFormat)")
        return true
    }

    func stop() {
        if !running {
            return
        }
        running = false

        engine.inputNode.removeTap(onBus: 0)
        engine.stop()

        do {
            try AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            os_log("AVAudioSession deactivate failed: %{public}@",
                   log: log, type: .error, error.localizedDescription)
        }

        processingQueue.sync {
            self.pendingSamples.removeAll(keepingCapacity: false)
            self.callback = nil
        }

        os_log("AudioCapture stopped", log: log, type: .info)
    }

    // MARK: - Internal

    private func handleInputBuffer(_ inputBuffer: AVAudioPCMBuffer) {
        guard let converter = self.converter,
              let outputFormat = self.outputFormat else { return }

        // Capacity needs to cover the resampled frame count plus safety margin.
        let inputSampleRate = inputBuffer.format.sampleRate
        let outputSampleRate = outputFormat.sampleRate
        let ratio = outputSampleRate / inputSampleRate
        let outputCapacity = AVAudioFrameCount(Double(inputBuffer.frameLength) * ratio + 1024)

        guard let outputBuffer = AVAudioPCMBuffer(
            pcmFormat: outputFormat,
            frameCapacity: outputCapacity
        ) else { return }

        var error: NSError?
        var inputProvided = false

        let status = converter.convert(to: outputBuffer, error: &error) { _, outStatus in
            if !inputProvided {
                outStatus.pointee = .haveData
                inputProvided = true
                return inputBuffer
            }
            outStatus.pointee = .noDataNow
            return nil
        }

        if status == .error || error != nil {
            os_log("Converter error: %{public}@", log: log, type: .error,
                   error?.localizedDescription ?? "unknown")
            return
        }

        let frameCount = Int(outputBuffer.frameLength)
        guard frameCount > 0,
              let int16Ptr = outputBuffer.int16ChannelData?[0] else {
            return
        }

        var samples = [Int16](repeating: 0, count: frameCount)
        for i in 0..<frameCount {
            samples[i] = int16Ptr[i]
        }

        // Append + emit fixed 1280-sample chunks on a serial queue. Copying
        // each chunk before invoking the callback so the consumer can hold
        // the buffer beyond the call.
        processingQueue.async { [weak self] in
            guard let self = self, self.running else { return }
            self.pendingSamples.append(contentsOf: samples)
            while self.pendingSamples.count >= AudioCapture.frameSize {
                let frame = Array(self.pendingSamples.prefix(AudioCapture.frameSize))
                self.pendingSamples.removeFirst(AudioCapture.frameSize)
                self.callback?(frame)
            }
        }
    }
}
