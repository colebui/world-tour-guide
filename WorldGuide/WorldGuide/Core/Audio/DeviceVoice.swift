import AVFoundation

/// Reads a text aloud. The app uses the iPhone's own voice; tests have a silent one.
nonisolated protocol ReadingVoice {
    /// Reads `text` from the top, instead of whatever came before. Tells how far it is: 0 with the
    /// first sound, 1 when everything has been read. If it ends before that 1, it was broken off.
    func read(_ text: String) -> AsyncStream<Double>
    func pause()
    func goOn()
    func stop()
    /// Calls back once it's done with everything it was asked before.
    func afterThat(_ action: @escaping @MainActor @Sendable () -> Void)
}

/// The iPhone's own voice. The first time, iOS can take seconds to wake it up. So everything it's
/// asked happens in order on a queue of its own, and the screen never waits for it.
nonisolated final class DeviceVoice: NSObject, ReadingVoice, AVSpeechSynthesizerDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.cole.WorldGuide.voice", qos: .userInitiated)
    /// Only used on `queue`. Every text has a synthesizer of its own, because one that gets stuck stays stuck.
    private var reading: (voice: AVSpeechSynthesizer, text: String, progress: AsyncStream<Double>.Continuation)?

    func read(_ text: String) -> AsyncStream<Double> {
        let (stream, progress) = AsyncStream.makeStream(of: Double.self)
        queue.async { [self] in
            end()
            begin(text, progress)
        }
        return stream
    }

    func pause() { queue.async { [self] in reading?.voice.pauseSpeaking(at: .immediate) } }

    func goOn() {
        queue.async { [self] in
            guard let reading, !reading.voice.continueSpeaking(), !reading.voice.isSpeaking else { return }
            begin(reading.text, reading.progress)   // it had stopped rather than paused
        }
    }

    func stop() { queue.async { [self] in end() } }

    func afterThat(_ action: @escaping @MainActor @Sendable () -> Void) { queue.async { Task { @MainActor in action() } } }

    private func begin(_ text: String, _ progress: AsyncStream<Double>.Continuation) {
        let voice = AVSpeechSynthesizer(), utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: "en-US")   // guides are written in English
        reading = (voice, text, progress)
        voice.delegate = self
        voice.speak(utterance)
    }

    private func end() {
        guard let reading else { return }
        self.reading = nil
        reading.progress.finish()
        // One that's stuck may never come back from this, so the next text waits for a second at most.
        nonisolated(unsafe) let voice = reading.voice
        let isQuiet = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .userInitiated).async {
            voice.stopSpeaking(at: .immediate)
            isQuiet.signal()
        }
        _ = isQuiet.wait(timeout: .now() + 1)
    }

    // MARK: - What iOS says back, on a thread of its choice

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        tell(0, from: synthesizer)
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, willSpeakRangeOfSpeechString range: NSRange,
                           utterance: AVSpeechUtterance) {
        tell(Double(range.location) / Double(max(utterance.speechString.utf16.count, 1)), from: synthesizer)
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        tell(1, from: synthesizer, isLast: true)
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        tell(nil, from: synthesizer, isLast: true)
    }

    /// Passes the news on, unless it's about a text that has been replaced since.
    private func tell(_ fraction: Double?, from voice: AVSpeechSynthesizer, isLast: Bool = false) {
        nonisolated(unsafe) let voice = voice   // kept until then, so that a new one can't have its address
        queue.async { [self] in
            guard let reading, reading.voice === voice else { return }
            if let fraction { reading.progress.yield(fraction) }
            guard isLast else { return }
            self.reading = nil
            reading.progress.finish()
        }
    }
}
