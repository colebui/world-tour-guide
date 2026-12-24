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
    /// Played to the end. Playing it again starts over.
    private(set) var isFinished = false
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
    /// What the play button does right now.
    var buttonLabel: String {
        switch status {
        case .playing: "Pause"
        case .loading: "Stop"
        case .idle, .paused: isFinished ? "Play again" : "Play"
        }
    }

    /// Called when a guide someone wanted to hear couldn't be loaded.
    @ObservationIgnored var onFailure: ((GuideFailure) -> Void)?

    @ObservationIgnored private let player = AVQueuePlayer()
    /// The first sentences, while they play on their own and the whole narration gets ready behind them.
    @ObservationIgnored private var openingItem: AVPlayerItem?
    /// It has played, and the whole narration isn't there yet.
    @ObservationIgnored private var isOpeningOver = false
    @ObservationIgnored private let voice = AVSpeechSynthesizer()
    @ObservationIgnored private let voiceDelegate = VoiceDelegate()
    @ObservationIgnored private var startTask: Task<Void, Never>?
    @ObservationIgnored private var resumeTask: Task<Void, Never>?
    /// From Listen until Pause. A phone call silences the narration without changing this, so we
    /// know whether to go on afterwards.
    @ObservationIgnored private var wantsToPlay = false
    @ObservationIgnored private var backgroundTask = UIBackgroundTaskIdentifier.invalid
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
            guard let self, usesDeviceVoice else { return }
            elapsed = duration * fraction
        }
        voiceDelegate.onFinish = { [weak self] in
            guard let self, usesDeviceVoice else { return }
            finished()
        }
    }

    // MARK: - Controls

    func isPlaying(_ place: Place) -> Bool { guide?.id == place.id && (status == .playing || status == .loading) }

    /// Plays a guide, or pauses and resumes it if it's the current one. A guide that's still being
    /// written starts the moment its narration is ready.
    func listen(to guide: Guide) {
        if self.guide?.id == guide.id { return toggle() }
        stopSound()
        self.guide = guide
        status = .loading
        isFinished = false
        elapsed = 0
        duration = 0
        artwork = nil
        wantsToPlay = true
        keepAwake()
        Perf.start(.listenToSound, for: guide.id, onPhone: guide.opening.map { AudioStore.shared.file(for: $0.url) != nil } ?? false)
        startTask = Task { await start(guide) }
    }

    func toggle() {
        switch status {
        case .playing: pause()
        case .paused: resume()
        case .loading: stop()
        case .idle: break
        }
    }

    func pause() {
        wantsToPlay = false
        silence()
    }

    func resume() {
        guard status == .paused, let guide else { return }
        wantsToPlay = true
        status = .playing   // the button answers right away
        resumeTask?.cancel()
        resumeTask = Task {
            await Self.activateSession()
            guard !Task.isCancelled else { return }
            if !usesDeviceVoice {
                if isFinished { seek(to: 0) }
                player.playImmediately(atRate: Float(speed))
            } else if voice.isPaused {
                voice.continueSpeaking()
            } else {
                speak(guide)   // it had read everything, so from the top
            }
            publishNowPlaying()
        }
    }

    func seek(to seconds: TimeInterval) {
        guard canSeek else { return }
        isFinished = false
        elapsed = min(max(seconds, 0), duration)
        let whole = player.items().last
        if openingItem != nil { playWhole() }   // the opening is only its first seconds
        whole?.seek(to: CMTime(seconds: elapsed, preferredTimescale: 600),
                    toleranceBefore: .zero, toleranceAfter: .zero, completionHandler: nil)
        publishNowPlaying()
    }

    func skip(_ seconds: TimeInterval) { seek(to: elapsed + seconds) }

    /// Stops and hides the player.
    func stop() {
        wantsToPlay = false
        stopSound()
        guide = nil
        status = .idle
        isFinished = false
        letSleep()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        Self.deactivateSession()
    }

    // MARK: - Starting

    private func start(_ guide: Guide) async {
        await Self.activateSession()   // now, because iOS doesn't let an app do this from the background
        for await isSettled in Observations({ guide.canNarrate || guide.phase.failure != nil }) where isSettled { break }
        guard !Task.isCancelled else { return }
        if let failure = guide.phase.failure, guide.audioURL == nil {
            stop()
            onFailure?(failure)
            return
        }

        setUpRemoteCommands()
        async let picture: Void = loadArtwork(for: guide)
        if guide.opening != nil || guide.audioURL != nil { await play(guide) } else { speak(guide) }
        guard !Task.isCancelled else { return }
        publishNowPlaying()
        await picture
    }

    /// Plays the recording. The opening is usually on the phone, so it's heard at once. The whole
    /// narration goes on where it ends. For a new guide, that one may still be on its way.
    private func play(_ guide: Guide) async {
        usesDeviceVoice = false
        let opening = guide.opening
        if let opening {
            let item = Self.item(AudioStore.shared.file(for: opening.url) ?? opening.url)
            openingItem = item
            player.insert(item, after: nil)
            player.playImmediately(atRate: Float(speed))
            for await isSettled in Observations({ guide.audioURL != nil || !guide.isArriving }) where isSettled { break }
            guard !Task.isCancelled, !usesDeviceVoice else { return }
        }
        guard let remote = guide.audioURL else {
            // The rest couldn't be recorded, so the iPhone's voice reads the guide.
            player.removeAllItems()
            openingItem = nil
            return speak(guide)
        }

        let whole = Self.item(remote)
        if let opening, let openingItem {
            whole.seek(to: CMTime(seconds: opening.seconds, preferredTimescale: 600),
                       toleranceBefore: .zero, toleranceAfter: .zero, completionHandler: nil)
            player.insert(whole, after: openingItem)
            if isOpeningOver { playWhole() } else { player.actionAtItemEnd = .advance }
        } else {
            player.insert(whole, after: nil)
            player.playImmediately(atRate: Float(speed))
        }
        if let length = try? await whole.asset.load(.duration), length.isNumeric, player.items().contains(whole) {
            duration = length.seconds
        }
    }

    /// Goes from the opening to the whole narration, which waits in the queue at the same spot.
    private func playWhole() {
        openingItem = nil
        isOpeningOver = false
        player.actionAtItemEnd = .pause   // it stays there when it's over, to be played again
        player.advanceToNextItem()
        if wantsToPlay { player.playImmediately(atRate: Float(speed)) }
    }

    private static func item(_ url: URL) -> AVPlayerItem {
        let item = AVPlayerItem(url: url)
        item.audioTimePitchAlgorithm = .timeDomain   // clearest for speech at other speeds
        return item
    }

    /// Reads the guide from the top with the iPhone's own voice.
    private func speak(_ guide: Guide) {
        let script = (guide.text?.script ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !script.isEmpty else { return stop() }
        voice.stopSpeaking(at: .immediate)
        usesDeviceVoice = true
        isFinished = false
        elapsed = 0
        duration = Double(script.count) / 15   // about 15 characters a second
        let utterance = AVSpeechUtterance(string: script)
        utterance.voice = AVSpeechSynthesisVoice(language: "en-US")   // guides are written in English
        voice.speak(utterance)
        started()
    }

    private func started() {
        if status == .loading { Perf.finish(.listenToSound, for: guide?.id) }
        status = .playing
        letSleep()
    }

    /// Pauses the sound, whoever asked for it.
    private func silence() {
        guard status == .playing else { return }
        resumeTask?.cancel()
        status = .paused
        if usesDeviceVoice { voice.pauseSpeaking(at: .word) } else { player.pause() }
        publishNowPlaying()
    }

    private func stopSound() {
        startTask?.cancel()
        startTask = nil
        resumeTask?.cancel()
        resumeTask = nil
        player.pause()
        player.removeAllItems()
        player.actionAtItemEnd = .pause
        openingItem = nil
        isOpeningOver = false
        voice.stopSpeaking(at: .immediate)
        usesDeviceVoice = false
    }

    private func finished() {
        guard guide != nil, !isFinished else { return }
        wantsToPlay = false
        isFinished = true
        status = .paused
        elapsed = duration
        publishNowPlaying()
        Self.deactivateSession()   // lets music that was playing before go on
    }

    // MARK: - Watching playback

    private func observePlayer() {
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 600), queue: .main
        ) { [weak self] time in
            MainActor.assumeIsolated {
                guard let self, self.status == .playing, !self.usesDeviceVoice, !self.isFinished, time.isNumeric else { return }
                self.elapsed = time.seconds
            }
        }

        // The player can also be paused from outside, for example by a phone call.
        player.publisher(for: \.timeControlStatus)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.playerChanged() }
            .store(in: &subscriptions)

        player.publisher(for: \.currentItem?.status)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] status in if status == .failed { self?.fallBackToVoice() } }
            .store(in: &subscriptions)

        observe(AVPlayerItem.didPlayToEndTimeNotification) { player, note in player.reachedEnd(of: note.object as? AVPlayerItem) }
        observe(AVPlayerItem.failedToPlayToEndTimeNotification) { player, note in
            if note.object as? AVPlayerItem === player.player.currentItem { player.fallBackToVoice() }
        }
        observe(AVAudioSession.interruptionNotification) { $0.interrupted($1) }
        observe(AVAudioSession.routeChangeNotification) { $0.routeChanged($1) }
    }

    private func observe(_ name: Notification.Name, _ action: @escaping (NarrationPlayer, Notification) -> Void) {
        NotificationCenter.default.publisher(for: name)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] note in if let self { action(self, note) } }
            .store(in: &subscriptions)
    }

    private func reachedEnd(of item: AVPlayerItem?) {
        if let openingItem, item === openingItem {
            if player.items().contains(where: { $0 !== openingItem }) {
                self.openingItem = nil   // the queue goes on to the whole narration by itself
                player.actionAtItemEnd = .pause
            } else {
                isOpeningOver = true   // the whole narration is still being made
                status = .loading
            }
        } else if item === player.currentItem {
            finished()
        }
    }

    private func playerChanged() {
        guard guide != nil, !usesDeviceVoice, player.currentItem != nil else { return }
        switch player.timeControlStatus {
        case .playing: started()
        case .paused: if status == .playing { status = .paused }
        case .waitingToPlayAtSpecifiedRate: break
        @unknown default: break
        }
        publishNowPlaying()
    }

    /// A recording that won't play shouldn't leave someone with silence.
    private func fallBackToVoice() {
        guard let guide, !usesDeviceVoice, player.currentItem != nil else { return }
        Logger.app.error("narration file failed; using the device voice")
        player.removeAllItems()
        openingItem = nil
        usesDeviceVoice = true
        if wantsToPlay { speak(guide) }
        publishNowPlaying()
    }

    /// A phone call, an alarm or Siri. Afterwards the narration goes on if it was playing.
    private func interrupted(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        switch type {
        case .began:
            silence()
        case .ended:
            let options = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt).map(AVAudioSession.InterruptionOptions.init)
            if options?.contains(.shouldResume) == true, wantsToPlay { resume() }
        @unknown default:
            break
        }
    }

    /// Taking the headphones off pauses, so a guide never carries on out loud.
    private func routeChanged(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable, status != .loading else { return }
        pause()
    }

    // MARK: - Audio session

    /// Turning the session on or off can take a while, so it happens off the main thread, in order.
    private nonisolated static let sessionQueue = DispatchQueue(label: "com.cole.WorldGuide.audio-session", qos: .userInitiated)

    private nonisolated static func activateSession() async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            sessionQueue.async {
                do {
                    try AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
                    try AVAudioSession.sharedInstance().setActive(true)
                } catch {
                    Logger.app.error("audio session: \(error.localizedDescription, privacy: .public)")
                }
                done.resume()
            }
        }
    }

    private nonisolated static func deactivateSession() {
        sessionQueue.async {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    /// Someone may lock the phone right after tapping Listen. This gives the narration time to start.
    private func keepAwake() {
        guard backgroundTask == .invalid else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Start narration") { [weak self] in
            self?.letSleep()
        }
    }

    private func letSleep() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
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
        if let url = guide.photos.first.flatMap({ URL(string: $0.url) }) {
            image = await Pictures.shared.picture(url, width: 500)
        }
        if image == nil {
            image = await PlaceSnapshots.shared.image(for: guide.place, size: .small)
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
