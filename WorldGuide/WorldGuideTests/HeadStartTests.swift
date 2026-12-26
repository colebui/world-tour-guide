import AVFoundation
import CoreLocation
import Foundation
import Testing
import UIKit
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

    @Test func aHeadStartEndsUnlessSomeoneOpenedTheGuide() async {
        let garden = makePlace("Garden"), over = Date.now + 3
        source.ahead = guides(tower, museum, until: over)
        source.events = [.complete(FakeGuides.content(for: garden.id))]
        let store = launch(), opened = store.guide(for: tower), glanced = store.guide(for: museum)
        store.prefetch([tower, museum])
        #expect(await eventually { glanced.text != nil })   // also when its time is over by then
        store.load(tower)
        await store.preview(museum)
        guard Date.now < over else { return }   // the Mac stood still for so long that this run can't tell
        #expect(opened.phase == .ready && glanced.phase == .ready, "its card may show the guide until then")
        #expect(await eventually { !glanced.isOnPhone })
        store.closeWhatIsOver()
        #expect(opened.phase == .ready && opened.isOnPhone)
        #expect(glanced.phase == .idle && glanced.text?.summary == "Short.", "opening it is the server's to decide again")

        // The files say the same, also without a connection.
        source.nextError = URLError(.notConnectedToInternet)
        let later = launch()
        later.load(tower)
        later.load(museum)
        #expect(await eventually { later.guide(for: tower).phase == .ready })
        #expect(await eventually { later.guide(for: museum).phase == .failed(.offline) })
        #expect(source.calls == 1)

        // The first guide of the new day brings the others back.
        source.ahead = guides(museum, until: .distantFuture)
        store.load(garden)
        #expect(await eventually { glanced.isOnPhone })
    }

    @Test func aGuideThatOnlyACardAskedForIsOpenUntilMidnight() async throws {
        source.events = [.complete(FakeGuides.content(for: tower.id))]
        let store = launch()
        await store.preview(tower)
        #expect(await eventually { !files().isEmpty })
        let until = try #require(try keptItem().openUntil)
        #expect(until > .now && until == Calendar.current.startOfDay(for: until))
        store.load(tower)
        #expect(await eventually { (try? keptItem().openUntil == nil) == true }, "now someone opened it")
    }

    @Test func lookingAtTheCardOfAnOpenedGuideDoesNotEndIt() async throws {
        source.events = [.complete(FakeGuides.content(for: tower.id))]
        launch().load(tower)
        #expect(await eventually { !files().isEmpty })
        let savedAt = try keptItem().savedAt, later = launch()
        later.isTodayOpen = { true }
        await later.preview(tower)   // asks for the narration, which was missing
        #expect(await eventually { (try? keptItem().savedAt) ?? savedAt != savedAt })
        #expect(try keptItem().openUntil == nil && source.calls == 2)
    }

    @Test func aGuideWhoseNarrationGotLostIsKeptAndAskedForAgain() async {
        source.events = [.complete(FakeGuides.content(for: tower.id))]
        source.error = URLError(.networkConnectionLost)
        let store = launch(), guide = store.guide(for: tower)
        store.isTodayOpen = { true }
        store.load(tower)
        #expect(await eventually { !files().isEmpty })
        #expect(guide.phase == .ready && guide.audioURL == nil && source.calls == 1)

        source.error = nil
        source.events = [.complete(FakeGuides.content(for: tower.id, audio: "https://a.example/x.mp3"))]
        store.load(tower)
        #expect(await eventually { guide.audioURL != nil })
        #expect(guide.phase == .ready && source.calls == 2)
    }

    @Test func whatWasMissingFromAGuideIsAskedForWhenThatCostsNothing() async {
        source.events = [.complete(FakeGuides.content(for: tower.id))]
        launch().load(tower)
        #expect(await eventually { !files().isEmpty })

        /// Opens the guide after another launch, and waits until the server isn't asked anymore.
        func openAgain(isTodayOpen: Bool) async -> Guide {
            let store = launch(), guide = store.guide(for: tower)
            store.isTodayOpen = { isTodayOpen }
            store.load(tower)
            #expect(await eventually { guide.phase == .ready && !guide.isArriving })
            store.load(tower)
            #expect(guide.phase == .ready && guide.text?.history == "Old.")
            return guide
        }
        _ = await openAgain(isTodayOpen: false)
        #expect(source.calls == 1, "it might cost a free day")
        _ = await openAgain(isTodayOpen: true)
        #expect(source.calls == 2, "once, and the guide stays as it was")

        source.events = [.partial(PartialPlaceContent(summary: "Shorter.")), .complete(FakeGuides.content(
            for: tower.id, audio: "https://a.example/x.mp3", photos: ["https://a.example/x.jpg"]))]
        let finished = await openAgain(isTodayOpen: true)
        #expect(finished.photos.count == 1 && finished.audioURL != nil && source.calls == 3)
        #expect(await eventually { (try? String(contentsOf: files()[0], encoding: .utf8))?.contains("x.mp3") == true })
        _ = await openAgain(isTodayOpen: true)
        #expect(source.calls == 3, "nothing is missing anymore")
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

    @Test func aQuestionThatFailedIsAskedAgain() async {
        source.error = URLError(.notConnectedToInternet)
        let store = launch()
        store.prefetch([tower])
        #expect(await eventually { source.askedAhead.count == 1 })
        source.error = nil
        source.ahead = guides(tower, until: .distantFuture)
        #expect(await eventually {
            store.prefetch([tower])
            return store.guide(for: tower).isOnPhone
        })
        #expect(source.askedAhead == [["tower"], ["tower"]])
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

    /// While it's being written, a file has another name.
    private func files() -> [URL] {
        ((try? FileManager.default.contentsOfDirectory(at: folder.url, includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.pathExtension == "json" }
    }

    private func keptItem() throws -> GuideShelf.Item {
        try JSONDecoder().decode(GuideShelf.Item.self, from: Data(contentsOf: try #require(files().first)))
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

    @Test func aFileThatIsNamedLikeASizeKeepsItsName() {
        let commons = "https://upload.wikimedia.org/wikipedia/commons/"
        let file = URL(string: commons + "a/ab/1280px-Tower.jpg")!
        #expect(Pictures.address(of: file, width: 250) == file)
        let wide = URL(string: commons + "thumb/a/ab/1280px-Tower.jpg/1280px-1280px-Tower.jpg")!
        #expect(Pictures.address(of: wide, width: 250).absoluteString == commons + "thumb/a/ab/1280px-Tower.jpg/250px-1280px-Tower.jpg")
    }
}

/// Someone waits for one thing of a kind at a time, so these take turns.
@MainActor @Suite(.serialized)
struct PerfTests {
    private func timed(_ action: String) -> [Perf.Timing] { Perf.timings.filter { $0.action == action } }

    /// A page that takes a long time to draw.
    private final class SlowPage: UIView {
        override func draw(_ rect: CGRect) { Thread.sleep(forTimeInterval: 0.2) }
    }

    @Test func aWaitGoesOnUntilThePageIsDrawn() async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.isHidden = false
        defer { window.isHidden = true }
        // After the run loop's own work the main queue usually gets its turn before iOS draws. Not always, so five times.
        for _ in 1...5 {
            let before = timed("tap_to_guide").count
            RunLoop.main.perform {
                MainActor.assumeIsolated {
                    Perf.start(.tapToGuide, for: "slow")
                    window.addSubview(SlowPage(frame: window.bounds))
                    Perf.finish(.tapToGuide, for: "slow")
                }
            }
            #expect(await eventually { timed("tap_to_guide").count > before })
            let time = try #require(timed("tap_to_guide").last)
            #expect(time.ms >= 200)
        }
    }

    @Test func aWaitIsTimedOnceAndOnlyForThePlaceThatWasTapped() async {
        let before = timed("tap_to_guide").count
        Perf.start(.tapToGuide, for: "a", onPhone: true)
        Perf.finish(.tapToGuide, for: "b")
        Perf.start(.tapToGuide, for: "a", onPhone: false)   // tapped again: only this time counts
        Perf.finish(.tapToGuide, for: "a")
        Perf.finish(.tapToGuide, for: "a")
        #expect(await eventually { timed("tap_to_guide").count > before })
        #expect(timed("tap_to_guide").count == before + 1 && timed("tap_to_guide").last?.cache == "miss")
    }

    @Test func aWaitForSomethingThatIsNotComingIsNotTimed() async {
        let before = timed("tap_to_photos").count, launches = timed("launch_to_pins").count
        Perf.launch = (.now, wasAhead: false, hasPins: false)
        Perf.cancel(.launchToPins)   // the map knows that it won't get any, before the app is on the screen
        Perf.appOpened()
        Perf.finish(.launchToPins)
        Perf.start(.tapToPhotos, for: "a")
        Perf.cancel(for: "a")
        Perf.finish(.tapToPhotos, for: "a")
        Perf.start(.tapToPhotos, for: "b")
        Perf.finish(.tapToPhotos, for: "b")
        #expect(await eventually { timed("tap_to_photos").count > before })
        #expect(timed("tap_to_photos").count == before + 1 && timed("launch_to_pins").count == launches)
    }

    /// For a walking alert, iOS may have started the app an hour before someone opens it.
    @Test func openingTheAppIsTimedFromWhenSomeoneOpensIt() async {
        let before = timed("launch_to_pins").count
        func open(startedAgo seconds: Int, wasAhead: Bool = false, hasPins: Bool = false) {
            Perf.launch = (.now - .seconds(seconds), wasAhead, hasPins: false)
            if hasPins { Perf.finish(.launchToPins) }
            Perf.appOpened()
            if !hasPins { Perf.finish(.launchToPins) }
        }
        open(startedAgo: 3_600)
        open(startedAgo: 3_600, hasPins: true)
        open(startedAgo: 2, wasAhead: true)
        open(startedAgo: 2)
        #expect(await eventually { timed("launch_to_pins").count == before + 4 })
        let times = timed("launch_to_pins").suffix(4)
        #expect(times.allSatisfy { $0.ms < 60_000 } && times.last?.ms ?? 0 >= 2_000)
        #expect(times.map(\.cache) == ["hit", "hit", "hit", nil])
    }

    @Test func aCardOnlyWaitsForItsWordsOnADayThatIsOpen() async {
        let newDay = TestApp().app, openDay = TestApp(usedDays: [AccountModel.today]).app
        let before = timed("tap_to_first_words").count
        newDay.map.onSelect?(makePlace("Closed"))
        Perf.finish(.tapToFirstWords, for: "closed")
        openDay.map.onSelect?(makePlace("Open"))
        Perf.finish(.tapToFirstWords, for: "open")
        #expect(await eventually { timed("tap_to_first_words").count > before })
        #expect(timed("tap_to_first_words").count == before + 1)
    }

    @Test func whatIsSentSaysNothingAboutWhoOrWhere() throws {
        let timing = Perf.Timing(action: "tap_to_photos", ms: 12, cache: "miss", network: "wifi")
        let json = try JSONEncoder().encode(Perf.Report(timings: [timing]))
        let report = try #require(JSONSerialization.jsonObject(with: json) as? [String: Any])
        #expect(Set(report.keys) == ["app_version", "timings"])
        let timings = try #require(report["timings"] as? [[String: Any]])
        #expect(timings.map { Set($0.keys) } == [["action", "ms", "cache", "network"]])
    }
}

extension OneAtATime {
    /// A new guide has the opening of its narration first. It plays by itself, and the whole narration
    /// goes on where it ends.
    @MainActor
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
            listen(to: .opening(Opening(url: url, seconds: seconds)))
        }

        private func listen(to event: ContentEvent) {
            source.events = [event]
            let guides = GuideStore(source: source), tower = makePlace("Tower")
            guides.load(tower)
            player.listen(to: guides.guide(for: tower))
        }

        /// The server sends the rest of the guide.
        private func completeGuide(audio: URL?) {
            source.rest?.yield(.complete(FakeGuides.content(audio: audio?.absoluteString)))
            source.rest?.finish()
        }

        /// Where the player was, and the seconds since we began to follow it.
        private typealias Heard = (position: TimeInterval, time: TimeInterval)

        /// Follows the player to the end, or until `isEnough`. It looks often enough to see a wrong place that's only there
        /// for a moment, and counts its looks and not the seconds, because GitHub's Macs can stand still for half a minute.
        private func follow(until isEnough: () -> Bool = { false }) async -> [Heard] {
            var heard: [Heard] = []
            let start = ContinuousClock.now
            for _ in 0..<50_000 {
                try? await Task.sleep(for: .milliseconds(1))
                if player.elapsed != heard.last?.position {
                    heard.append((player.elapsed, (ContinuousClock.now - start) / .seconds(1)))
                }
                if player.isFinished || isEnough() { break }
            }
            return heard
        }

        /// No second is heard twice, and none is skipped, because then it would be ahead of the clock. Positions come every
        /// half second.
        private func isSmooth(_ heard: [Heard]) -> Bool {
            zip(heard, heard.dropFirst()).allSatisfy { $1.position - $0.position > -0.1 }
                && heard.allSatisfy { $0.position - heard[0].position < $0.time + 0.75 }
        }

        @Test func theWholeNarrationGoesOnWhereItsOpeningEnds() async throws {
            let whole = try recording(seconds: 4)
            listen(toOpening: try recording(seconds: 2), seconds: 2)
            #expect(await eventually { player.status == .playing })
            completeGuide(audio: whole)
            let heard = await follow()
            #expect(player.isFinished && !player.usesDeviceVoice && abs(player.duration - 4) < 0.2)
            #expect(isSmooth(heard), "\(heard)")
        }

        @Test func anOpeningThatIsOverWaitsForTheRest() async throws {
            let whole = try recording(seconds: 3)
            listen(toOpening: try recording(seconds: 1), seconds: 1)
            #expect(await eventually { player.status == .playing })
            #expect(await eventually { player.status == .loading })
            completeGuide(audio: whole)
            let heard = await follow()
            #expect(player.isFinished && !player.usesDeviceVoice)
            #expect(heard[0].position > 0.4 && isSmooth(heard), "\(heard)")
        }

        /// Claude thinks about the rest of a new guide, and that can take longer than the opening does.
        @Test func longerOpeningsGoOnUntilTheWholeNarrationIsThere() async throws {
            let longer = try recording(seconds: 2), longest = try recording(seconds: 3), whole = try recording(seconds: 4)
            listen(toOpening: try recording(seconds: 1), seconds: 1)
            #expect(await eventually { player.status == .playing })
            source.rest?.yield(.opening(Opening(url: longer, seconds: 2)))   // while the first one plays
            var isWaiting: Bool { player.status == .loading }
            let first = await follow { isWaiting && player.elapsed > 1.4 }
            source.rest?.yield(.opening(Opening(url: longest, seconds: 3)))   // and this one when the second is over
            let second = await follow { isWaiting && player.elapsed > 2.4 }
            completeGuide(audio: whole)
            let third = await follow()
            #expect(player.isFinished && !player.usesDeviceVoice && abs(player.duration - 4) < 0.2)
            for heard in [first, second, third] { #expect(isSmooth(heard), "\(heard)") }
            #expect(second[0].position > 1.4 && third[0].position > 2.4, "each one went on where the one before ended")
        }

        @Test func pausedBetweenTheOpeningAndTheRestItStaysQuiet() async throws {
            let whole = try recording(seconds: 3)
            listen(toOpening: try recording(seconds: 1), seconds: 1)
            #expect(await eventually { player.status == .playing })
            #expect(await eventually { player.status == .loading })
            player.toggle()
            #expect(player.status == .paused)
            player.toggle()
            #expect(player.status == .loading, "there's nothing to play yet")
            player.toggle()
            completeGuide(audio: whole)
            #expect(await eventually { player.duration > 0 })
            try await Task.sleep(for: .seconds(0.8))
            #expect(player.status == .paused && player.elapsed < 1.2)
            player.toggle()
            let heard = await follow()
            #expect(player.isFinished && !player.usesDeviceVoice && isSmooth(heard), "\(heard)")
        }

        @Test func jumpingAheadLeavesTheOpening() async throws {
            let whole = try recording(seconds: 90)
            listen(toOpening: try recording(seconds: 35), seconds: 35)
            #expect(await eventually { player.status == .playing })
            completeGuide(audio: whole)
            #expect(await eventually { player.canSeek })
            player.seek(to: 40)
            let heard = await follow { player.elapsed > 40.4 }
            #expect(player.elapsed > 40.4 && player.status == .playing)
            #expect(heard.allSatisfy { $0.position > 39.9 } && isSmooth(heard), "it plays on from there: \(heard)")
            player.stop()
        }

        /// Until a jump has arrived, the player itself still tells the old place.
        @Test func twoQuickJumpsAddUp() async throws {
            listen(to: .complete(FakeGuides.content(audio: try recording(seconds: 90).absoluteString)))
            #expect(await eventually { player.canSeek && player.elapsed > 0.4 })
            let start = player.elapsed
            player.skip(15)
            try await Task.sleep(for: .milliseconds(10))
            player.skip(15)
            #expect(player.elapsed >= start + 29.9)
            let heard = await follow { player.elapsed > start + 30.9 }
            #expect(player.elapsed > start + 30.9 && isSmooth(heard), "\(heard)")
            player.stop()
        }

        @Test func aNarrationThatBreaksOffGoesOnFromTheSameSpotOnce() async throws {
            listen(to: .complete(FakeGuides.content(audio: try recording(seconds: 90).absoluteString)))
            #expect(await eventually { player.canSeek && player.status == .playing })
            player.seek(to: 40)
            player.recordingFailed()
            let heard = await follow { player.elapsed > 40.9 }
            #expect(player.elapsed > 40.9 && player.status == .playing && !player.usesDeviceVoice)
            #expect(heard.allSatisfy { $0.position > 39.9 } && isSmooth(heard), "\(heard)")
            player.recordingFailed()
            #expect(player.usesDeviceVoice, "it doesn't try forever")
            player.stop()
        }

        @Test func aBrokenOpeningDoesNotCostTheNarration() async throws {
            let whole = try recording(seconds: 2)
            let broken = URL.temporaryDirectory.appending(path: "\(UUID().uuidString).mp3")
            try Data("not a recording".utf8).write(to: broken)
            listen(toOpening: broken, seconds: 9)
            try await Task.sleep(for: .seconds(1))
            completeGuide(audio: whole)
            let heard = await follow()
            #expect(player.isFinished && !player.usesDeviceVoice && abs(player.duration - 2) < 0.2)
            #expect(heard[0].position < 0.6 && isSmooth(heard), "from the start: \(heard)")
        }

        @Test func aBrokenNarrationIsReadByTheIPhone() async throws {
            let broken = URL.temporaryDirectory.appending(path: "\(UUID().uuidString).mp3")
            try Data("not a recording".utf8).write(to: broken)
            listen(toOpening: try recording(seconds: 60), seconds: 60)   // longer than `eventually` waits
            #expect(await eventually { player.status == .playing })
            completeGuide(audio: broken)
            #expect(await eventually { player.usesDeviceVoice && player.duration > 0 }, "without waiting for the opening to end")
            player.stop()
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
}
