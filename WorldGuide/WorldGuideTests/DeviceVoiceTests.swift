import AVFoundation
import Testing
@testable import WorldGuide

/// Says nothing by itself, and writes down what it's asked.
private final class FakeVoice: ReadingVoice {
    /// Makes the first sound as soon as it's asked to read.
    var beginsAtOnce = false
    private(set) var log: [String] = []
    private(set) var progress: AsyncStream<Double>.Continuation?

    func read(_ text: String) -> AsyncStream<Double> {
        log.append("read")
        let (stream, progress) = AsyncStream.makeStream(of: Double.self)
        self.progress = progress
        if beginsAtOnce { progress.yield(0) }
        return stream
    }

    func pause() { log.append("pause") }
    func goOn() { log.append("go on") }
    func stop() { log.append("stop") }
    func afterThat(_ action: @escaping @MainActor @Sendable () -> Void) { Task { @MainActor in action() } }
}

extension OneAtATime {
    /// A guide without a recording is read by the iPhone's own voice, which can be slow to wake up.
    @MainActor
    struct DeviceVoiceTests {
        private let voice = FakeVoice(), source = FakeGuides(), tower = makePlace("Tower")
        private let phoneCall = Notification(name: AVAudioSession.interruptionNotification, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue,
        ])
        private let endOfCall = Notification(name: AVAudioSession.interruptionNotification, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
            AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
        ])
        private let headphonesOff = Notification(name: AVAudioSession.routeChangeNotification, userInfo: [
            AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue,
        ])

        /// Asks for a guide that has no recording. It's still being written until the store loads it.
        private func listen(on player: NarrationPlayer) -> GuideStore {
            source.events = [.complete(FakeGuides.content())]
            let guides = GuideStore(source: source)
            player.listen(to: guides.guide(for: tower))
            return guides
        }

        /// The same, up to where the voice is asked to read it.
        private func ask(_ player: NarrationPlayer) async {
            listen(on: player).load(tower)
            #expect(await eventually { !voice.log.isEmpty })
        }

        @Test func itPlaysFromTheFirstSoundToTheLast() async {
            let player = NarrationPlayer(voice: voice)
            await ask(player)
            #expect(player.status == .loading && player.usesDeviceVoice, "nothing is heard yet")
            voice.progress?.yield(0)
            #expect(await eventually { player.status == .playing })
            voice.progress?.yield(0.5)
            #expect(await eventually { player.progress == 0.5 })
            player.toggle()
            #expect(player.status == .paused && voice.log.last == "pause")
            player.toggle()
            #expect(await eventually { voice.log.last == "go on" })
            voice.progress?.yield(1)
            voice.progress?.finish()
            #expect(await eventually { player.isFinished && player.status == .paused })
            player.toggle()
            #expect(await eventually { voice.log == ["read", "pause", "go on", "read"] }, "again from the top")
            player.stop()
        }

        @Test func aVoiceThatDoesNotAnswerIsGivenUp() async throws {
            let player = NarrationPlayer(voice: voice, patience: .seconds(1))
            var complaints = 0
            player.onNoVoice = { complaints += 1 }
            await ask(player)
            #expect(await eventually { complaints == 1 })
            #expect(player.status == .paused && player.isVoiceMissing && voice.log == ["read", "stop"])

            voice.beginsAtOnce = true
            player.toggle()
            #expect(await eventually { voice.log == ["read", "stop", "read"] }, "Play tries again")
            try await Task.sleep(for: .seconds(1.5))
            #expect(player.status == .playing && !player.isVoiceMissing && complaints == 1, "this time it began in time")
            player.stop()
        }

        @Test func aVoiceThatDoesNotGoOnIsGivenUp() async {
            voice.beginsAtOnce = true
            let player = NarrationPlayer(voice: voice, patience: .seconds(1))
            await ask(player)
            voice.progress?.yield(0.5)
            #expect(await eventually { player.progress == 0.5 })
            player.toggle()
            player.toggle()
            #expect(await eventually { voice.log.last == "go on" })
            player.toggle()
            #expect(player.status == .paused && voice.log.last == "pause", "paused again before the next word, it keeps its place")
            player.toggle()
            #expect(await eventually { player.isVoiceMissing && player.status == .paused })
            player.toggle()
            #expect(await eventually { voice.log.last == "read" && player.status == .playing }, "Play reads it from the top")
            player.stop()
        }

        @Test func aVoiceThatFallsSilentHalfwayIsGivenUp() async throws {
            voice.beginsAtOnce = true
            let player = NarrationPlayer(voice: voice, patience: .seconds(1))
            var complaints = 0
            player.onNoVoice = { complaints += 1 }
            await ask(player)
            voice.progress?.yield(0.25)
            #expect(await eventually { player.progress == 0.25 })
            player.toggle()
            try await Task.sleep(for: .seconds(3.5))
            #expect(player.status == .paused && complaints == 0, "paused, it may be silent for as long as it likes")
            player.toggle()
            #expect(await eventually { voice.log.last == "go on" })
            voice.progress?.yield(0.5)
            #expect(await eventually { player.progress == 0.5 && player.status == .playing })
            #expect(await eventually { complaints == 1 })
            #expect(player.status == .paused && player.isVoiceMissing && voice.log == ["read", "pause", "go on", "stop"])
            player.stop()
        }

        @Test func pausedBeforeItBeginsItStaysQuiet() async throws {
            let player = NarrationPlayer(voice: voice, patience: .seconds(1))
            var complaints = 0
            player.onNoVoice = { complaints += 1 }
            await ask(player)
            voice.progress?.finish()   // it ends before it began, so this counts as no answer
            #expect(await eventually { complaints == 1 && player.status == .paused })
            player.toggle()
            #expect(await eventually { voice.log.last == "read" })
            player.toggle()
            #expect(player.status == .paused && voice.log.last == "stop")
            try await Task.sleep(for: .seconds(1.5))
            #expect(player.status == .paused && complaints == 1, "nobody is waiting for it anymore")
            player.stop()
        }

        @Test func aPhoneCallBeforeTheFirstSoundHoldsItBack() async {
            let player = NarrationPlayer(voice: voice)
            await ask(player)
            player.interrupted(phoneCall)
            #expect(player.status == .paused && voice.log == ["read", "stop"])
            player.interrupted(endOfCall)
            #expect(await eventually { voice.log == ["read", "stop", "read"] }, "after the call it's read")
            player.stop()
        }

        @Test func brokenOffInTheMiddleItIsNotFinished() async {
            voice.beginsAtOnce = true
            let player = NarrationPlayer(voice: voice)
            await ask(player)
            voice.progress?.yield(0.4)
            voice.progress?.finish()
            #expect(await eventually { player.status == .paused })
            #expect(!player.isFinished && !player.isVoiceMissing)
            player.interrupted(phoneCall)   // iOS can say so later than the voice
            player.interrupted(endOfCall)
            #expect(await eventually { voice.log == ["read", "read"] && player.status == .playing })
            player.stop()
        }

        @Test func aRecordingThatDoesNotPlayIsReadOnce() async throws {
            let broken = URL.temporaryDirectory.appending(path: "\(UUID().uuidString).mp3")
            try Data("not a recording".utf8).write(to: broken)
            source.events = [.complete(FakeGuides.content(audio: broken.absoluteString))]
            let player = NarrationPlayer(voice: voice), guides = GuideStore(source: source)
            guides.load(tower)
            player.listen(to: guides.guide(for: tower))
            #expect(await eventually { !voice.log.isEmpty })
            voice.progress?.yield(0)
            #expect(await eventually { player.status == .playing })
            #expect(player.usesDeviceVoice && voice.log == ["read"])
            player.stop()
        }

        @Test func pausedWhileItIsBeingWrittenItWaitsForPlay() async throws {
            let player = NarrationPlayer(voice: voice)
            let guides = listen(on: player)
            player.routeChanged(headphonesOff)
            #expect(player.status == .paused)
            guides.load(tower)
            #expect(await eventually { player.usesDeviceVoice }, "the text is there")
            try await Task.sleep(for: .seconds(0.2))
            #expect(player.status == .paused && voice.log.isEmpty, "so it doesn't start on the loudspeaker")
            player.toggle()
            #expect(await eventually { voice.log == ["read"] })
            player.stop()
        }

        @Test func aPhoneCallWhileItIsBeingWrittenHoldsItBack() async {
            let player = NarrationPlayer(voice: voice)
            let guides = listen(on: player)
            player.interrupted(phoneCall)
            guides.load(tower)
            #expect(await eventually { player.usesDeviceVoice })
            #expect(player.status == .paused && voice.log.isEmpty)
            player.interrupted(endOfCall)
            #expect(await eventually { voice.log == ["read"] })
            player.stop()
        }
    }
}
