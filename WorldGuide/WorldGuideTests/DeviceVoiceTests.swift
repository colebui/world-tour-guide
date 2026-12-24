import Foundation
import Testing
@testable import WorldGuide

/// Says nothing by itself, and writes down what it's asked.
private final class FakeVoice: ReadingVoice {
    private(set) var log: [String] = []
    private(set) var progress: AsyncStream<Double>.Continuation?

    func read(_ text: String) -> AsyncStream<Double> {
        log.append("read")
        let (stream, progress) = AsyncStream.makeStream(of: Double.self)
        self.progress = progress
        return stream
    }

    func pause() { log.append("pause") }
    func goOn() { log.append("go on") }
    func stop() { log.append("stop") }
}

/// A guide without a recording is read by the iPhone's own voice, which can be slow to wake up.
@MainActor
struct DeviceVoiceTests {
    private let voice = FakeVoice(), source = FakeGuides()

    /// Asks for a guide that has no recording.
    private func listen(on player: NarrationPlayer) async {
        source.events = [.complete(FakeGuides.content())]
        let guides = GuideStore(source: source), tower = makePlace("Tower")
        guides.load(tower)
        player.listen(to: guides.guide(for: tower))
        #expect(await eventually { !voice.log.isEmpty })
    }

    @Test func itPlaysFromTheFirstSoundToTheLast() async {
        let player = NarrationPlayer(voice: voice)
        await listen(on: player)
        #expect(player.status == .loading && player.usesDeviceVoice, "nothing is heard yet")
        voice.progress?.yield(0)
        #expect(await eventually { player.status == .playing })
        voice.progress?.yield(0.5)
        #expect(await eventually { player.progress == 0.5 })
        player.toggle()
        #expect(player.status == .paused && voice.log.last == "pause")
        player.toggle()
        #expect(await eventually { voice.log.last == "go on" })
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
        await listen(on: player)
        #expect(await eventually { complaints == 1 })
        #expect(player.status == .paused && player.guide != nil && voice.log == ["read", "stop"])

        player.toggle()
        #expect(await eventually { voice.log == ["read", "stop", "read"] }, "Play tries again")
        voice.progress?.yield(0)
        try await Task.sleep(for: .seconds(1.5))
        #expect(player.status == .playing && complaints == 1, "this time it began in time")
        player.stop()
    }

    @Test func pausedBeforeItBeginsItStaysQuiet() async throws {
        let player = NarrationPlayer(voice: voice, patience: .seconds(1))
        var complaints = 0
        player.onNoVoice = { complaints += 1 }
        await listen(on: player)
        voice.progress?.finish()   // it breaks off, so this counts as no answer
        #expect(await eventually { complaints == 1 && player.status == .paused })
        player.toggle()
        #expect(await eventually { voice.log.last == "read" })
        player.toggle()
        #expect(player.status == .paused && voice.log.last == "stop")
        try await Task.sleep(for: .seconds(1.5))
        #expect(player.status == .paused && complaints == 1, "nobody is waiting for it anymore")
        player.stop()
    }
}
