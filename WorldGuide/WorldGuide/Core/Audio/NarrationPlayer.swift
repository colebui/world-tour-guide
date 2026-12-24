import AVFoundation
import Combine
import MediaPlayer
import Observation
import OSLog
import UIKit

/// Plays a guide's narration: play, pause, seek, speed, the lock screen and headphone buttons. When
/// a guide has no recording it's read out by the iPhone's own voice instead.
@Observable
final class NarrationPlayer {
    enum Status: Equatable {
        case idle
        /// Waiting for the narration to be written or downloaded.
        case loading
        case playing, paused
    }

    /// The guide being narrated. Stays set while paused or finished, so the bar stays up.
    private(set) var guide: Guide?
    private(set) var status: Status = .idle
    private(set) var elapsed: TimeInterval = 0
    private(set) var duration: TimeInterval = 0
    /// True while the iPhone's voice reads the text. It can pause but not seek.
    private(set) var usesDeviceVoice = false

    var speed: Double {
        didSet {
            guard speed != oldValue else { return }
            player.defaultRate = Float(speed)
            if status == .playing, !usesDeviceVoice { player.rate = Float(speed) }
            publishNowPlaying()
        }
    }

    var place: Place? { guide?.place }
    var canSeek: Bool { !usesDeviceVoice && duration > 0 }
    var progress: Double { duration > 0 ? min(max(elapsed / duration, 0), 1) : 0 }

    @ObservationIgnored private let player = AVPlayer()
    @ObservationIgnored private let voice = AVSpeechSynthesizer()
    @ObservationIgnored private let voiceDelegate = VoiceDelegate()
    @ObservationIgnored private var startTask: Task<Void, Never>?
    @ObservationIgnored private var timeObserver: Any?
    @ObservationIgnored private var subscriptions: Set<AnyCancellable> = []
    @ObservationIgnored private var artwork: MPMediaItemArtwork?
    @ObservationIgnored private var hasRemoteCommands = false

    init(speed: Double = 1) {
        self.speed = speed
        player.defaultRate = Float(speed)
        observePlayer()
        voice.delegate = voiceDelegate
        voiceDelegate.onProgress = { [weak self] fraction in
            guard let self else { return }
            elapsed = duration * fraction
        }
        voiceDelegate.onFinish = { [weak self] in self?.finished() }
    }

    // MARK: - Controls

    func isPlaying(_ place: Place) -> Bool { guide?.id == place.id && (status == .playing || status == .loading) }

    /// Plays a guide, or pauses and resumes it if it's the current one. A guide that's still being
    /// written starts the moment its narration is ready.
    func listen(to guide: Guide) {
        if self.guide?.id == guide.id, status != .idle { return toggle() }
        stopSound()
        self.guide = guide
        status = .loading
        elapsed = 0
        duration = 0
        artwork = nil
        Perf.mark(.audioRequested, placeID: guide.id)
        startTask = Task { await start(guide) }
    }

    func toggle() {
        switch status {
        case .playing: pause()
        case .paused: resume()
        case .loading: stop()
        case .idle: if let guide { listen(to: guide) }
        }
    }

    func pause() {
        if usesDeviceVoice { voice.pauseSpeaking(at: .word) } else { player.pause() }
        status = .paused
        publishNowPlaying()
    }

    func resume() {
        guard guide != nil else { return }
        activateSession()
        if usesDeviceVoice {
            voice.continueSpeaking()
        } else {
            if duration > 0, elapsed >= duration - 0.5 { seek(to: 0) }
            player.playImmediately(atRate: Float(speed))
        }
        status = .playing
        publishNowPlaying()
    }

    func seek(to seconds: TimeInterval) {
        guard canSeek else { return }
        elapsed = min(max(seconds, 0), duration)
        player.seek(to: CMTime(seconds: elapsed, preferredTimescale: 600),
                    toleranceBefore: .zero, toleranceAfter: .zero)
        publishNowPlaying()
    }

    func skip(_ seconds: TimeInterval) { seek(to: elapsed + seconds) }

    /// Stops and hides the player.
    func stop() {
        stopSound()
        guide = nil
        status = .idle
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    // MARK: - Starting

    private func start(_ guide: Guide) async {
        for await isReady in Observations({ guide.canNarrate || guide.phase.isFailed }) where isReady { break }
        guard !Task.isCancelled, self.guide?.id == guide.id else { return }
        if guide.phase.isFailed, guide.audioURL == nil { return stop() }

        activateSession()
        setUpRemoteCommands()
        if let remote = guide.audioURL {
            await play(remote)
        } else {
            speak(guide.text?.script ?? "")
        }
        guard !Task.isCancelled, self.guide?.id == guide.id else { return }
        publishNowPlaying()
        await loadArtwork(for: guide)
    }

    private func play(_ remote: URL) async {
        let url = await AudioStore.playableURL(for: remote)
        guard !Task.isCancelled else { return }
        usesDeviceVoice = false
        let item = AVPlayerItem(url: url)
        item.audioTimePitchAlgorithm = .timeDomain   // clearest for speech at other speeds
        player.replaceCurrentItem(with: item)
        player.playImmediately(atRate: Float(speed))
        if let length = try? await item.asset.load(.duration), length.isNumeric, player.currentItem === item {
            duration = length.seconds
        }
    }

    private func speak(_ script: String) {
        let script = script.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !script.isEmpty else { return stop() }
        usesDeviceVoice = true
        duration = Double(script.count) / 15   // about 15 characters a second
        let utterance = AVSpeechUtterance(string: script)
        utterance.voice = AVSpeechSynthesisVoice(language: "en-US")   // guides are written in English
        voice.speak(utterance)
        status = .playing
        Perf.mark(.audioStarted, placeID: guide?.id)
    }

    private func stopSound() {
        startTask?.cancel()
        startTask = nil
        player.pause()
        player.replaceCurrentItem(with: nil)
        voice.stopSpeaking(at: .immediate)
        usesDeviceVoice = false
    }

    private func finished() {
        guard guide != nil else { return }
        status = .paused
        elapsed = duration
        publishNowPlaying()
    }

    // MARK: - Watching playback

    private func observePlayer() {
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 600), queue: .main
        ) { [weak self] time in
            MainActor.assumeIsolated {
                guard let self, self.status == .playing, !self.usesDeviceVoice, time.isNumeric else { return }
                self.elapsed = time.seconds
            }
        }

        // The player can also be paused from outside: a phone call, or headphones being unplugged.
        player.publisher(for: \.timeControlStatus)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] state in self?.playerChanged(to: state) }
            .store(in: &subscriptions)

        NotificationCenter.default.publisher(for: AVPlayerItem.didPlayToEndTimeNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] note in
                guard let self, note.object as? AVPlayerItem === player.currentItem else { return }
                finished()
            }
            .store(in: &subscriptions)

        NotificationCenter.default.publisher(for: AVPlayerItem.failedToPlayToEndTimeNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.fallBackToVoice() }
            .store(in: &subscriptions)

        player.publisher(for: \.currentItem?.status)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] status in if status == .failed { self?.fallBackToVoice() } }
            .store(in: &subscriptions)

        NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] note in self?.interrupted(note) }
            .store(in: &subscriptions)
    }

    private func playerChanged(to state: AVPlayer.TimeControlStatus) {
        guard guide != nil, !usesDeviceVoice, player.currentItem != nil else { return }
        switch state {
        case .playing:
            if status == .loading { Perf.mark(.audioStarted, placeID: guide?.id) }
            status = .playing
        case .paused:
            if status == .playing { status = .paused }
        case .waitingToPlayAtSpecifiedRate:
            break
        @unknown default:
            break
        }
        publishNowPlaying()
    }

    /// A recording that won't play shouldn't leave someone with silence.
    private func fallBackToVoice() {
        guard let guide, !usesDeviceVoice else { return }
        Logger.app.error("narration file failed; using the device voice")
        player.replaceCurrentItem(with: nil)
        speak(guide.text?.script ?? "")
        publishNowPlaying()
    }

    private func interrupted(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        switch type {
        case .began:
            if status == .playing { pause() }
        case .ended:
            let options = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt).map(AVAudioSession.InterruptionOptions.init)
            if options?.contains(.shouldResume) == true, status == .paused { resume() }
        @unknown default:
            break
        }
    }

    private func activateSession() {
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
            try AVAudioSession.sharedInstance().setActive(true)
        } catch {
            Logger.app.error("audio session: \(error.localizedDescription, privacy: .public)")
        }
    }

    // MARK: - Lock screen and headphones

    private func setUpRemoteCommands() {
        guard !hasRemoteCommands else { return }
        hasRemoteCommands = true
        let center = MPRemoteCommandCenter.shared()
        func on(_ command: MPRemoteCommand, _ action: @escaping (NarrationPlayer) -> Void) {
            command.addTarget { [weak self] _ in
                guard let self else { return .commandFailed }
                action(self)
                return .success
            }
        }
        on(center.playCommand) { $0.resume() }
        on(center.pauseCommand) { $0.pause() }
        on(center.togglePlayPauseCommand) { $0.toggle() }
        center.skipForwardCommand.preferredIntervals = [15]
        center.skipBackwardCommand.preferredIntervals = [15]
        on(center.skipForwardCommand) { $0.skip(15) }
        on(center.skipBackwardCommand) { $0.skip(-15) }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let self, let event = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            seek(to: event.positionTime)
            return .success
        }
    }

    private func publishNowPlaying() {
        guard let guide else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: guide.place.name,
            MPMediaItemPropertyArtist: "World Guide",
            MPNowPlayingInfoPropertyElapsedPlaybackTime: elapsed,
            MPNowPlayingInfoPropertyPlaybackRate: status == .playing ? speed : 0,
        ]
        if duration > 0 { info[MPMediaItemPropertyPlaybackDuration] = duration }
        if let artwork { info[MPMediaItemPropertyArtwork] = artwork }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        let center = MPRemoteCommandCenter.shared()
        center.skipForwardCommand.isEnabled = canSeek
        center.skipBackwardCommand.isEnabled = canSeek
        center.changePlaybackPositionCommand.isEnabled = canSeek
    }

    private func loadArtwork(for guide: Guide) async {
        var image: UIImage?
        if let url = guide.photos.first.flatMap({ URL(string: $0.url) }),
           let (data, _) = try? await URLSession.shared.data(from: url) {
            image = UIImage(data: data)
        }
        if image == nil {
            image = await PlaceSnapshots.shared.image(for: guide.place, size: CGSize(width: 260, height: 170))
        }
        guard let image, self.guide?.id == guide.id else { return }
        artwork = Self.makeArtwork(image)
        publishNowPlaying()
    }

    /// The system asks for the picture on its own thread, so this can't belong to the main actor.
    private nonisolated static func makeArtwork(_ image: UIImage) -> MPMediaItemArtwork {
        MPMediaItemArtwork(boundsSize: image.size) { _ in image }
    }

    private final class VoiceDelegate: NSObject, AVSpeechSynthesizerDelegate {
        var onProgress: ((Double) -> Void)?
        var onFinish: (() -> Void)?

        nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer,
                                           willSpeakRangeOfSpeechString range: NSRange, utterance: AVSpeechUtterance) {
            let fraction = Double(range.location) / Double(max(utterance.speechString.utf16.count, 1))
            Task { @MainActor in self.onProgress?(fraction) }
        }

        nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
            Task { @MainActor in self.onFinish?() }
        }
    }
}

extension Guide.Phase {
    var isFailed: Bool { if case .failed = self { true } else { false } }
}
