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
    private(set) var elapsed: TimeInterval = 0 { didSet { noteQuarter() } }
    private(set) var duration: TimeInterval = 0
    /// True while the iPhone's voice reads the text. It can pause but not seek.
    private(set) var usesDeviceVoice = false
    /// The iPhone's voice was asked to read and didn't begin. Play tries it again.
    private(set) var isVoiceMissing = false

    var speed: Double {
        didSet {
            guard speed != oldValue else { return }
            Journey.log(.listenSpeedChanged, Int(speed * 100))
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
        case .loading: elapsed > 0 ? "Pause" : "Stop"
        case .idle, .paused: isFinished ? "Play again" : "Play"
        }
    }

    /// Called when a guide someone wanted to hear couldn't be loaded.
    @ObservationIgnored var onFailure: ((GuideFailure) -> Void)?
    /// Called when that happens, with `isVoiceMissing`.
    @ObservationIgnored var onNoVoice: (() -> Void)?

    @ObservationIgnored private let player = AVQueuePlayer()
    /// The first sentences, until they've been heard.
    @ObservationIgnored private var openingItem: AVPlayerItem?
    /// Where that ends. The narration goes on from there.
    @ObservationIgnored private var openingEnd: TimeInterval = 0
    /// Where the recording that plays goes on after the one before it. Until it's there, it says that it's at 0.
    @ObservationIgnored private var goesOnFrom: TimeInterval = 0
    /// The whole narration. It waits in the queue behind the opening, if there is one.
    @ObservationIgnored private var wholeItem: AVPlayerItem?
    /// The latest jump, until it's there. Until then the player still tells, and often plays, the old place.
    @ObservationIgnored private var jump: UUID?
    /// After a recording that broke off, the narration went on at the same spot. It does that once.
    @ObservationIgnored private var hasTriedAgain = false
    @ObservationIgnored private let voice: any ReadingVoice
    /// How long the voice may take to begin.
    @ObservationIgnored private let patience: Duration
    /// Follows the voice, from asking it to read a guide until it has read everything.
    @ObservationIgnored private var reading: Task<Void, Never>?
    /// Goes off when the voice takes too long. It's gone once the voice has begun.
    @ObservationIgnored private var alarm: Task<Void, any Error>?
    /// Goes off when the voice falls silent halfway.
    @ObservationIgnored private var wordAlarm: Task<Void, any Error>?
    @ObservationIgnored private var startTask: Task<Void, Never>?
    @ObservationIgnored private var resumeTask: Task<Void, Never>?
    /// From Listen until Pause. A phone call silences the narration without changing this, so we
    /// know whether to go on afterwards.
    @ObservationIgnored private var wantsToPlay = false
    /// During that phone call, unless someone taps Play or Listen.
    @ObservationIgnored private var isInterrupted = false
    /// How many quarters of this guide someone has got through, for the journey. Nil before the first word.
    @ObservationIgnored private var quarters: Int?
    /// Someone may lock the phone right after tapping Listen or Play. This gives the narration time to start.
    @ObservationIgnored private let timeToStart = BackgroundTime("Start narration")
    @ObservationIgnored private var timeObserver: Any?
    @ObservationIgnored private var subscriptions: Set<AnyCancellable> = []
    @ObservationIgnored private var artwork: MPMediaItemArtwork?
    @ObservationIgnored private var hasRemoteCommands = false

    init(speed: Double = 1, voice: any ReadingVoice = DeviceVoice(), patience: Duration = .seconds(10)) {
        self.speed = speed
        self.voice = voice
        self.patience = patience
        player.defaultRate = Float(speed)
        observePlayer()
    }

    // MARK: - Controls

    func isPlaying(_ place: Place) -> Bool { guide?.id == place.id && (status == .playing || status == .loading) }

    /// Plays a guide, or pauses and resumes it if it's the current one. A guide that's still being
    /// written starts the moment its first sentences are recorded.
    func listen(to guide: Guide) {
        if self.guide?.id == guide.id { return toggle() }
        stopSound()
        self.guide = guide
        status = .loading
        isFinished = false
        elapsed = 0
        duration = 0
        artwork = nil
        quarters = nil
        hasTriedAgain = false
        wantsToPlay = true
        isInterrupted = false
        timeToStart.begin()
        Perf.start(.listenToSound, for: guide.id, onPhone: guide.opening.map { AudioStore.shared.file(for: $0.url) != nil } ?? false)
        startTask = Task { await start(guide) }
        publishNowPlaying()   // the lock screen may still show the guide before this one
    }

    func toggle() {
        switch status {
        case .loading where elapsed == 0:
            Journey.log(.listenStopped)
            stop()
        case .playing, .loading:
            Journey.log(.listenPaused)
            pause()
        case .paused:
            Journey.log(.listenResumed)
            resume()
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
        isInterrupted = false
        // Before the first recording is there, and between the opening and the rest of a new guide,
        // there's nothing to play yet. `start` plays what comes.
        let isWaiting = !usesDeviceVoice && openingItem == nil && wholeItem == nil
        status = isWaiting ? .loading : .playing   // the button answers right away
        resumeTask?.cancel()
        resumeTask = Task {
            await Self.activateSession()
            guard !Task.isCancelled, !isWaiting else { return }
            if !usesDeviceVoice {
                if isFinished { seek(to: 0) }
                play()
            } else if reading != nil {
                voice.goOn()
                if elapsed > 0 { waitForVoice() }   // it tells its words, so the next one is due
            } else {
                speak(guide)   // it had read everything or never began, so from the top
            }
            publishNowPlaying()
        }
    }

    func seek(to seconds: TimeInterval) {
        guard canSeek, wholeItem != nil else { return }
        isFinished = false
        elapsed = min(max(seconds, 0), duration)
        if openingItem != nil { leaveOpening() }   // that's only the first seconds
        goesOnFrom = 0
        jumpToElapsed()
        publishNowPlaying()
    }

    func skip(_ seconds: TimeInterval) {
        Journey.log(seconds < 0 ? .listenSkippedBack : .listenSkippedForward)
        seek(to: elapsed + seconds)
    }

    /// Stops and hides the player.
    func stop() {
        wantsToPlay = false
        stopSound()
        guide = nil
        status = .idle
        isFinished = false
        timeToStart.end()
        Perf.cancel(.listenToSound)
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        letOthersPlay()
    }

    // MARK: - Starting

    /// Nobody has paused since Listen, and there's no phone call.
    private var mayPlay: Bool { wantsToPlay && !isInterrupted }

    /// Plays the opening first. It's usually on the phone, so it's heard at once, and the whole
    /// narration goes on where it ends. For a new guide that one is still being made meanwhile. Until
    /// it's there, longer openings go on.
    private func start(_ guide: Guide, withOpening: Bool = true) async {
        await Self.activateSession()   // now, because iOS doesn't let an app do this from the background
        for await isSettled in Observations({ guide.canNarrate || guide.phase.failure != nil }) where isSettled { break }
        guard !Task.isCancelled else { return }
        setUpRemoteCommands()
        async let picture: Void = loadArtwork(for: guide)

        if withOpening, let opening = guide.opening { play(opening) }
        for await (longer, isSettled) in Observations({ (guide.longerOpening, guide.audioURL != nil || !guide.isArriving) }) {
            if isSettled { break }
            guard withOpening, let longer else { continue }
            if openingItem == nil { play(longer) } else { AudioStore.shared.fetch(longer.url) }   // for when that one is over
        }
        guard !Task.isCancelled else { return }
        if status == .paused { timeToStart.end() }   // everything is here, and nobody is waiting for it

        if let url = guide.audioURL {
            let item = Self.item(url)
            wholeItem = item
            player.insert(item, after: nil)
            if openingEnd > 0 {
                Self.move(item, to: openingEnd)
                if openingItem == nil { leaveOpening() }   // it's over already
            } else {
                if elapsed > 0 { jumpToElapsed() }   // the one before broke off there
                play()
            }
            do {
                let length = try await item.asset.load(.duration)
                if length.isNumeric, wholeItem === item { duration = length.seconds }
            } catch {
                // No connection, for example. Better one voice from the start than another one halfway.
                if wholeItem === item { useDeviceVoice(for: guide) }
            }
        } else if let failure = guide.phase.failure {
            stop()
            Journey.log(.listenFailed, failure.detail)
            onFailure?(failure)
        } else {
            useDeviceVoice(for: guide)
        }
        guard !Task.isCancelled else { return }
        publishNowPlaying()
        await picture
    }

    /// Plays an opening from where the one before it ended, if it's longer than that.
    @discardableResult
    private func play(_ opening: Opening) -> Bool {
        guard opening.seconds > openingEnd else { return false }
        let item = Self.item(AudioStore.shared.file(for: opening.url) ?? opening.url)
        openingItem = item
        goesOnFrom = openingEnd
        openingEnd = opening.seconds
        player.insert(item, after: nil)
        if goesOnFrom > 0 {
            Self.move(item, to: goesOnFrom)
            player.advanceToNextItem()
        }
        play()
        return true
    }

    /// Goes on to the whole narration, which waits behind the opening, at the same spot.
    private func leaveOpening() {
        openingItem = nil
        goesOnFrom = openingEnd
        player.advanceToNextItem()
        play()
    }

    /// Plays the recording that's first in line, unless someone has paused.
    private func play() {
        if mayPlay { player.playImmediately(atRate: Float(speed)) }
    }

    private static func item(_ url: URL) -> AVPlayerItem {
        let item = AVPlayerItem(url: url)
        item.audioTimePitchAlgorithm = .timeDomain   // clearest for speech at other speeds
        return item
    }

    /// Takes the whole narration to where the bar already is.
    private func jumpToElapsed() {
        guard let wholeItem else { return }
        let jump = UUID()
        self.jump = jump
        // Only a recording that's ready is sure to say when it's there (older versions of iOS even crash the app for
        // asking another one). So this runs again once it's ready.
        guard wholeItem.status == .readyToPlay else { return Self.move(wholeItem, to: elapsed) }
        Self.move(wholeItem, to: elapsed) { [weak self] _ in
            Task { @MainActor [weak self] in
                if self?.jump == jump { self?.jump = nil }
            }
        }
    }

    private static func move(_ item: AVPlayerItem, to seconds: TimeInterval, whenThere: (@Sendable (Bool) -> Void)? = nil) {
        item.seek(to: CMTime(seconds: seconds, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero,
                  completionHandler: whenThere)
    }

    private func useDeviceVoice(for guide: Guide) {
        stopRecording()
        usesDeviceVoice = true
        guard mayPlay else { return }
        if status == .paused { status = .playing }   // a recording that broke off
        speak(guide)
    }

    /// Reads the guide from the top with the iPhone's own voice, which iOS may first have to wake up.
    private func speak(_ guide: Guide) {
        let script = (guide.text?.script ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !script.isEmpty else { return stop() }
        stopVoice()
        isVoiceMissing = false
        isFinished = false
        elapsed = 0
        duration = Double(script.count) / 15   // about 15 characters a second
        let steps = voice.read(script)
        waitForVoice()
        reading = Task {
            for await fraction in steps {
                guard !Task.isCancelled else { return }
                if alarm != nil { voiceBegan() }
                elapsed = duration * fraction
                waitForNextWord()
            }
            guard !Task.isCancelled else { return }
            wordAlarm?.cancel()
            if progress == 1 { return finished() }
            if alarm != nil { return giveUpOnVoice() }
            reading = nil   // broken off from outside, for example by a phone call. Play reads it again
            status = .paused
            publishNowPlaying()
        }
    }

    /// Gives up on the voice if it isn't heard in time.
    private func waitForVoice() {
        timeToStart.begin()
        alarm?.cancel()
        alarm = Task {
            try await Task.sleep(for: patience)
            if !Task.isCancelled { giveUpOnVoice() }
        }
    }

    /// iOS can lose its voice in the middle of a text and not say so. A voice that doesn't tell its words, only that
    /// it began, isn't watched.
    private func waitForNextWord() {
        wordAlarm?.cancel()
        guard elapsed > 0, status == .playing else { return }
        wordAlarm = Task {
            try await Task.sleep(for: patience * 3)   // one long word, such as a web address, can take ten seconds
            if !Task.isCancelled { giveUpOnVoice() }
        }
    }

    private func voiceBegan() {
        alarm?.cancel()
        alarm = nil
        started()
        publishNowPlaying()
    }

    /// Leaves the guide open and paused, so Play can try again.
    private func giveUpOnVoice() {
        Logger.app.error("the device voice fell silent")
        stopVoice()
        wantsToPlay = false
        isVoiceMissing = true
        status = .paused
        timeToStart.end()
        Perf.cancel(.listenToSound)
        publishNowPlaying()
        letOthersPlay()
        Journey.log(.listenNoVoice)
        onNoVoice?()
    }

    private func stopVoice() {
        guard reading != nil else { return }
        reading?.cancel()
        reading = nil
        alarm?.cancel()
        alarm = nil
        wordAlarm?.cancel()
        voice.stop()
    }

    private func started() {
        if status == .loading {
            Perf.finish(.listenToSound, for: guide?.id)
            if quarters == nil {
                quarters = 0
                Journey.log(.listenHeard)
            }
        }
        status = .playing
        timeToStart.end()
    }

    /// Pauses the sound, or keeps it from starting, whoever asked for it.
    private func silence() {
        guard status == .playing || status == .loading else { return }
        resumeTask?.cancel()
        Perf.cancel(.listenToSound)
        status = .paused
        if !usesDeviceVoice {
            player.pause()
        } else if alarm == nil || elapsed > 0 {
            alarm?.cancel()
            alarm = nil
            wordAlarm?.cancel()
            voice.pause()
        } else {
            stopVoice()   // it hasn't begun yet
        }
        // Without sound iOS soon stops an app in the background, and the rest of a new guide with it.
        if wholeItem == nil, !usesDeviceVoice { timeToStart.begin() } else if !wantsToPlay { timeToStart.end() }
        publishNowPlaying()
    }

    private func stopSound() {
        startTask?.cancel()
        startTask = nil
        resumeTask?.cancel()
        resumeTask = nil
        stopRecording()
        stopVoice()
        usesDeviceVoice = false
        isVoiceMissing = false
    }

    private func stopRecording() {
        player.pause()
        player.removeAllItems()
        openingItem = nil
        openingEnd = 0
        goesOnFrom = 0
        wholeItem = nil
        jump = nil
    }

    /// Takes note of a quarter, a half and three quarters, the first time someone gets that far.
    private func noteQuarter() {
        let quarter = Int(progress * 4)
        guard let quarters, quarter > quarters, quarter < 4 else { return }
        self.quarters = quarter
        Journey.log(.listenReached, quarter * 25)
    }

    private func finished() {
        guard guide != nil, !isFinished else { return }
        reading = nil
        wantsToPlay = false
        isFinished = true
        status = .paused
        elapsed = duration
        Journey.log(.listenFinished)
        publishNowPlaying()
        letOthersPlay()
    }

    // MARK: - Watching playback

    private func observePlayer() {
        player.actionAtItemEnd = .pause   // a narration that's over stays, to be played again
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 600), queue: .main
        ) { [weak self] time in
            MainActor.assumeIsolated {
                guard let self, self.status == .playing, !self.usesDeviceVoice, !self.isFinished, self.jump == nil,
                      time.isNumeric, time.seconds > self.goesOnFrom - 0.1 else { return }
                // After the app was held up, the player's clock is past the end of its recording for a moment.
                self.elapsed = min(time, self.player.currentItem?.duration ?? time).seconds
            }
        }

        // The player can also be paused from outside, for example by a phone call.
        player.publisher(for: \.timeControlStatus)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.playerChanged() }
            .store(in: &subscriptions)

        player.publisher(for: \.currentItem?.status)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                let status = self?.player.currentItem?.status   // the news may be about a recording that's gone by now
                if status == .failed { self?.recordingFailed() }
                if status == .readyToPlay, self?.jump != nil { self?.jumpToElapsed() }
            }
            .store(in: &subscriptions)

        observe(AVPlayerItem.didPlayToEndTimeNotification) { player, note in player.reachedEnd(of: note.object as? AVPlayerItem) }
        observe(AVPlayerItem.failedToPlayToEndTimeNotification) { player, note in
            if note.object as? AVPlayerItem === player.player.currentItem { player.recordingFailed() }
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
        guard let item else { return }
        if item === wholeItem { return finished() }
        guard item === openingItem else { return }
        if wholeItem != nil { return leaveOpening() }
        if let longer = guide?.longerOpening, play(longer) { return }
        openingItem = nil
        if status != .paused { status = .loading }   // the whole narration is still being made
        timeToStart.begin()
    }

    private func playerChanged() {
        guard guide != nil, !usesDeviceVoice, player.currentItem != nil else { return }
        switch player.timeControlStatus {
        case .playing: started()
        case .paused: if status == .playing, openingItem == nil { status = .paused }   // an opening ends, and goes on
        case .waitingToPlayAtSpecifiedRate: timeToStart.begin()   // without sound iOS soon stops an app in the background
        @unknown default: break
        }
        publishNowPlaying()
    }

    /// A recording that won't play shouldn't leave someone with silence. This one and the next two aren't private, so the
    /// tests can call them.
    func recordingFailed() {
        guard let guide, !usesDeviceVoice, player.currentItem != nil else { return }
        Logger.app.error("narration file failed")
        // When the opening fails, the whole narration may well play. And one that has a length isn't broken: something else
        // went wrong, so it may play the next time.
        if openingItem != nil || (duration > 0 && !hasTriedAgain) {
            hasTriedAgain = true
            stopSound()
            if mayPlay { status = .loading }
            timeToStart.begin()
            startTask = Task { await start(guide, withOpening: false) }
        } else {
            useDeviceVoice(for: guide)
        }
        publishNowPlaying()
    }

    /// A phone call, an alarm or Siri. Afterwards the narration goes on if it was playing.
    func interrupted(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        switch type {
        case .began:
            isInterrupted = true
            silence()
        case .ended:
            isInterrupted = false
            let options = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt).map(AVAudioSession.InterruptionOptions.init)
            if options?.contains(.shouldResume) == true, wantsToPlay {
                silence()   // someone may have tapped Play during the call, which couldn't do anything
                resume()
            } else if status == .paused {
                wantsToPlay = false
            }
        @unknown default:
            break
        }
    }

    /// Taking the headphones off pauses, so a guide never carries on out loud.
    func routeChanged(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable else { return }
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

    /// Lets music go on that was playing before. The iPhone's voice may still be waking up to read, and
    /// turns the session on again when it does. So once that's over, this turns it off again.
    private func letOthersPlay() {
        Self.deactivateSession()
        voice.afterThat { [weak self] in
            if let self, !self.wantsToPlay { Self.deactivateSession() }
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
        on(center.playCommand) {
            Journey.log(.listenResumed)
            $0.resume()
        }
        on(center.pauseCommand) {
            Journey.log(.listenPaused)
            $0.pause()
        }
        on(center.togglePlayPauseCommand) { $0.toggle() }
        center.skipForwardCommand.preferredIntervals = [15]
        center.skipBackwardCommand.preferredIntervals = [15]
        on(center.skipForwardCommand) { $0.skip(15) }
        on(center.skipBackwardCommand) { $0.skip(-15) }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let self, let event = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            Journey.log(.listenScrubbed)
            seek(to: event.positionTime)
            return .success
        }
    }

    private func publishNowPlaying() {
        guard let guide else { return }
        let isHeard = status == .playing && alarm == nil   // the clock on the lock screen runs by itself
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: guide.place.name,
            MPMediaItemPropertyArtist: "World Guide",
            MPNowPlayingInfoPropertyElapsedPlaybackTime: elapsed,
            MPNowPlayingInfoPropertyPlaybackRate: !isHeard ? 0 : usesDeviceVoice ? 1 : speed,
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
        if image == nil, !Task.isCancelled {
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
}
