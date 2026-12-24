import AVFoundation

/// Reads a text aloud. The app uses the iPhone's own voice; tests have a silent one.
nonisolated protocol ReadingVoice {
    /// Reads `text` from the top, instead of whatever came before. Tells how far it is, from 0 to 1,
    /// beginning with the first sound. It ends when everything has been read, or with `stop`.
    func read(_ text: String) -> AsyncStream<Double>
    func pause()
    func goOn()
    func stop()
}

/// The iPhone's own voice. The first time, iOS can take seconds to wake it up. So everything it's
/// asked happens in order on a queue of its own, and the screen never waits for it.
nonisolated final class DeviceVoice: NSObject, ReadingVoice, AVSpeechSynthesizerDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.cole.WorldGuide.voice", qos: .userInitiated)
    // These two are only used on `queue`.
    private var synthesizer: AVSpeechSynthesizer?   // made by the first read, because that can take a while too
    private var reading: (text: AVSpeechUtterance, progress: AsyncStream<Double>.Continuation)?

    func read(_ text: String) -> AsyncStream<Double> {
        let (stream, progress) = AsyncStream.makeStream(of: Double.self)
        queue.async { [self] in
            end()
            let utterance = AVSpeechUtterance(string: text)
            utterance.voice = AVSpeechSynthesisVoice(language: "en-US")   // guides are written in English
            reading = (utterance, progress)
            let synthesizer = synthesizer ?? AVSpeechSynthesizer()
            self.synthesizer = synthesizer
            synthesizer.delegate = self
            synthesizer.speak(utterance)
        }
        return stream
    }

    func pause() { queue.async { [self] in synthesizer?.pauseSpeaking(at: .immediate) } }
    func goOn() { queue.async { [self] in synthesizer?.continueSpeaking() } }
    func stop() { queue.async { [self] in end() } }

    private func end() {
        guard let reading else { return }
        self.reading = nil
        synthesizer?.stopSpeaking(at: .immediate)
        reading.progress.finish()
    }

    // MARK: - What iOS says back, on a thread of its choice

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        tell(about: utterance) { $0.yield(0) }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, willSpeakRangeOfSpeechString range: NSRange,
                           utterance: AVSpeechUtterance) {
        let fraction = Double(range.location) / Double(max(utterance.speechString.utf16.count, 1))
        tell(about: utterance) { $0.yield(fraction) }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        tell(about: utterance) { $0.finish() }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        tell(about: utterance) { $0.finish() }
    }

    /// Passes the news on, unless it's about a text that has been replaced since.
    private func tell(about utterance: AVSpeechUtterance,
                      _ news: @escaping @Sendable (AsyncStream<Double>.Continuation) -> Void) {
        let id = ObjectIdentifier(utterance)
        queue.async { [self] in
            if let reading, ObjectIdentifier(reading.text) == id { news(reading.progress) }
        }
    }
}
