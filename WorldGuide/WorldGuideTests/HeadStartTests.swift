import AVFoundation
import CoreLocation
import Foundation
import Testing
@testable import WorldGuide

/// Guides that are on the phone before anyone taps, and what the store does with them.
@MainActor
struct HeadStartTests {
    private let source = FakeGuides()
    private let folder = CacheFolder(UUID().uuidString, in: .temporaryDirectory)
    private let tower = makePlace("Tower"), museum = makePlace("Museum")

    /// A store the way the app has it after a launch: nothing in memory, files from before.
    private func launch() -> GuideStore { GuideStore(source: source, shelf: GuideShelf(folder: folder)) }

    private func guides(_ places: Place..., until: Date?) -> GuidesAhead {
        GuidesAhead(guides: places.map { FakeGuides.content(for: $0.id) }, includedUntil: until)
    }

    @Test func whatIsOnScreenIsAskedForInOneQuestionAndOpensWithoutTheServer() async {
        source.ahead = guides(tower, museum, until: .distantFuture)
        let store = launch()
        store.prefetch([tower])
        store.prefetch([museum, tower])
        #expect(await eventually { store.guide(for: museum).isOnPhone })
        store.load(tower)
        #expect(store.guide(for: tower).phase == .ready, "in the same moment")
        #expect(source.askedAhead == [["tower", "museum"]] && source.calls == 0)
    }

    @Test func aGuideIsStillThereAfterALaunch() async {
        source.ahead = guides(tower, until: .distantFuture)
        let first = launch()
        first.prefetch([tower])
        #expect(await eventually { first.guide(for: tower).isOnPhone })
        first.load(tower)
        #expect(await eventually { !files().isEmpty })

        let second = launch()
        second.load(tower)
        #expect(await eventually { second.guide(for: tower).phase == .ready })
        #expect(source.calls == 0 && source.askedAhead.count == 1)
    }

    @Test func theServerDecidesAgainOnceTheHeadStartIsOver() async {
        source.ahead = guides(tower, until: .now - 1)
        source.events = [.complete(FakeGuides.content(for: tower.id))]
        let store = launch(), guide = store.guide(for: tower)
        store.prefetch([tower])
        #expect(await eventually { guide.text != nil })
        store.load(tower)
        #expect(guide.phase == .loading && guide.text?.summary == "Short.", "its card can stay as it is")
        #expect(await eventually { guide.phase == .ready })
        #expect(source.calls == 1)
    }

    @Test func aGuideThatWasOpenedStaysOpen() async {
        source.events = [.complete(FakeGuides.content(for: tower.id))]
        let first = launch()
        first.load(tower)
        #expect(await eventually { !files().isEmpty })
        source.error = URLError(.notConnectedToInternet)
        let second = launch()
        second.load(tower)
        #expect(await eventually { second.guide(for: tower).phase == .ready }, "without a connection")
        #expect(source.calls == 1)
    }

    @Test func aPreviewFillsTheCardAndTheFirstGuideOfTheDayBringsTheRest() async {
        source.ahead = GuidesAhead(previews: [.init(placeId: tower.id, summary: "A tower."), .init(placeId: museum.id, summary: "A museum.")])
        source.events = [.complete(FakeGuides.content(for: tower.id))]
        let store = launch()
        store.prefetch([tower, museum])
        #expect(await eventually { store.guide(for: museum).text?.summary == "A museum." })
        #expect(store.guide(for: museum).phase == .idle && !store.guide(for: museum).isOnPhone, "opening it is still the server's to decide")

        source.ahead = guides(museum, until: .distantFuture)
        store.load(tower)
        #expect(await eventually { store.guide(for: museum).isOnPhone })
        #expect(source.calls == 1 && source.askedAhead == [["tower", "museum"], ["museum"]])
    }

    @Test func aPlaceIsNotAskedAboutAgainAndAgain() async {
        let store = launch()
        store.prefetch([tower])
        #expect(await eventually { source.askedAhead.count == 1 })
        store.prefetch([tower])
        store.prefetch([museum])
        #expect(await eventually { source.askedAhead.count == 2 })
        #expect(source.askedAhead == [["tower"], ["museum"]])
    }

    @Test func leavingEmptiesThePhone() async {
        source.events = [.complete(FakeGuides.content(for: tower.id))]
        let store = launch()
        store.load(tower)
        #expect(await eventually { !files().isEmpty })
        store.clear()
        #expect(await eventually { files().isEmpty })
        #expect(store.guide(for: tower).phase == .idle)
    }

    @Test func aFileDoesNotSayWhichPlaceItIsFor() async throws {
        source.events = [.complete(FakeGuides.content(for: tower.id))]
        launch().load(tower)
        #expect(await eventually { !files().isEmpty })
        #expect(files().allSatisfy { !$0.lastPathComponent.contains("tower") })
        let text = try String(contentsOf: files()[0], encoding: .utf8)
        #expect(!text.contains("Tower"), "Google's names may not be kept")
    }

    private func files() -> [URL] {
        (try? FileManager.default.contentsOfDirectory(at: folder.url, includingPropertiesForKeys: nil)) ?? []
    }

    @Test func oneGuideThatCannotBeReadDoesNotCostTheOthers() async throws {
        let reply = """
        {"guides": [{"place_id": "a", "summary": "S", "tour_guide_intro": "T", "name": "Google's name",
                     "audio_url": "https://a.example/a.mp3", "audio_intro_url": "https://a.example/a-1.mp3", "audio_intro_ms": 9500},
                    {"place_id": "broken"}],
         "previews": [{"place_id": "b", "summary": "B", "photo": null}, {}], "included_until": "2026-12-25T06:00:00.000Z"}
        """
        let ahead = try await GuidesAhead.read(Data(reply.utf8))
        #expect(ahead.guides.map(\.placeId) == ["a"] && ahead.previews.map(\.placeId) == ["b"])
        #expect(ahead.guides[0].opening?.seconds == 9.5)
        #expect(ahead.includedUntil == Date(timeIntervalSince1970: 1_798_178_400))
    }
}

struct PictureTests {
    private let photo = URL(string: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Tower.jpg/1280px-Tower.jpg")!

    @Test func onlyAsManyPixelsAsFitTheSpace() {
        #expect(Pictures.width(toFill: .init(width: 56, height: 56)) == 250)
        #expect(Pictures.width(toFill: .init(width: 236, height: 152)) == 500)
        #expect(Pictures.width(toFill: .init(width: 402, height: 400)) == 1280)
        #expect(Pictures.width(toFill: .init(width: 1_024, height: 400)) == 1280, "there's nothing bigger")
    }

    @Test func wikimediaMakesEverySizeUnderItsOwnAddress() {
        #expect(Pictures.address(of: photo, width: 250).lastPathComponent == "250px-Tower.jpg")
        let small = URL(string: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Tower.jpg")!
        #expect(Pictures.address(of: small, width: 250) == small)
        let other = URL(string: "https://a.example/1280px-Tower.jpg")!
        #expect(Pictures.address(of: other, width: 250) == other)
    }
}

@MainActor
struct PerfTests {
    @Test func aWaitIsTimedOnceAndOnlyForThePlaceThatWasTapped() async {
        func timed() -> [Perf.Timing] { Perf.timings.filter { $0.action == "tap_to_guide" } }
        let before = timed().count
        Perf.start(.tapToGuide, for: "a", onPhone: true)
        Perf.finish(.tapToGuide, for: "b")
        Perf.finish(.tapToGuide, for: "a")
        Perf.finish(.tapToGuide, for: "a")
        #expect(await eventually { timed().count > before })
        #expect(timed().count == before + 1 && timed().last?.cache == "hit")
    }

    @Test func whatIsSentSaysNothingAboutWhoOrWhere() throws {
        let json = try JSONEncoder().encode(Perf.Timing(action: "tap_to_photos", ms: 12, cache: "miss", network: "wifi"))
        let keys = try #require(JSONSerialization.jsonObject(with: json) as? [String: Any]).keys
        #expect(Set(keys) == ["action", "ms", "cache", "network"])
    }
}

/// A new guide has the opening of its narration first. It plays by itself, and the whole narration
/// goes on where it ends.
@MainActor @Suite(.serialized)
struct NarrationHandoverTests {
    private let source = FakeGuides(), player = NarrationPlayer()

    init() { source.staysOpen = true }

    /// A quiet tone in a file of its own.
    private func recording(seconds: Double) throws -> URL {
        let url = URL.temporaryDirectory.appending(path: "\(UUID().uuidString).wav")
        let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1))
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(seconds * 44_100)))
        buffer.frameLength = buffer.frameCapacity
        let samples = try #require(buffer.floatChannelData)[0]
        for index in 0..<Int(buffer.frameLength) { samples[index] = 0.01 * sin(Float(index) * 0.06) }
        try AVAudioFile(forWriting: url, settings: format.settings).write(from: buffer)
        return url
    }

    /// Listens to a guide that has only its opening so far.
    private func listen(toOpening url: URL, seconds: Double) {
        source.events = [.opening(Opening(url: url, seconds: seconds))]
        let guides = GuideStore(source: source), tower = makePlace("Tower")
        guides.load(tower)
        player.listen(to: guides.guide(for: tower))
    }

    /// The server sends the rest of the guide.
    private func completeGuide(audio: URL?) {
        source.rest?.yield(.complete(FakeGuides.content(audio: audio?.absoluteString)))
        source.rest?.finish()
    }

    /// Every position the player goes through until the end.
    private func positions(within limit: Duration) async -> [TimeInterval] {
        var seen: [TimeInterval] = []
        let start = ContinuousClock.now
        while !player.isFinished, ContinuousClock.now - start < limit {
            if player.elapsed != seen.last { seen.append(player.elapsed) }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return seen + [player.elapsed]
    }

    @Test func theWholeNarrationGoesOnWhereItsOpeningEnds() async throws {
        let whole = try recording(seconds: 4)
        listen(toOpening: try recording(seconds: 2), seconds: 2)
        #expect(await eventually { player.status == .playing })
        completeGuide(audio: whole)
        let positions = await positions(within: .seconds(20))
        #expect(player.isFinished && !player.usesDeviceVoice && abs(player.duration - 4) < 0.2)
        #expect(positions == positions.sorted(), "it never goes back: \(positions)")
    }

    @Test func anOpeningThatIsOverWaitsForTheRest() async throws {
        let whole = try recording(seconds: 3)
        listen(toOpening: try recording(seconds: 1), seconds: 1)
        #expect(await eventually { player.status == .playing })
        #expect(await eventually { player.status == .loading })
        completeGuide(audio: whole)
        let positions = await positions(within: .seconds(20))
        #expect(player.isFinished && !player.usesDeviceVoice)
        #expect(positions[0] > 0.4 && positions == positions.sorted(), "it never goes back: \(positions)")
    }

    @Test func jumpingAheadLeavesTheOpening() async throws {
        let whole = try recording(seconds: 60)
        listen(toOpening: try recording(seconds: 4), seconds: 4)
        #expect(await eventually { player.status == .playing })
        completeGuide(audio: whole)
        #expect(await eventually { player.canSeek })
        player.seek(to: 40)
        try await Task.sleep(for: .seconds(1.5))
        #expect(player.elapsed >= 40 && player.elapsed < 45 && player.status == .playing)
        player.stop()
    }

    @Test func aBrokenOpeningDoesNotCostTheNarration() async throws {
        let whole = try recording(seconds: 1)
        let broken = URL.temporaryDirectory.appending(path: "\(UUID().uuidString).mp3")
        try Data("not a recording".utf8).write(to: broken)
        listen(toOpening: broken, seconds: 9)
        try await Task.sleep(for: .seconds(1))
        completeGuide(audio: whole)
        #expect(await eventually { player.isFinished })
        #expect(!player.usesDeviceVoice && abs(player.duration - 1) < 0.2)
    }

    @Test func withoutARecordingOfTheRestTheIPhoneReads() async throws {
        listen(toOpening: try recording(seconds: 4), seconds: 4)
        #expect(await eventually { player.status == .playing })
        completeGuide(audio: nil)
        #expect(await eventually { player.usesDeviceVoice })
        player.stop()
    }

    @Test func aGuideThatBreaksOffStopsAndSaysSo() async throws {
        var failure: GuideFailure?
        player.onFailure = { failure = $0 }
        listen(toOpening: try recording(seconds: 4), seconds: 4)
        #expect(await eventually { player.status == .playing })
        source.rest?.finish(throwing: URLError(.timedOut))
        #expect(await eventually { failure == .unavailable })
        #expect(player.status == .idle && player.guide == nil)
    }
}
