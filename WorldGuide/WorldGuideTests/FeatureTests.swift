import CoreLocation
import Foundation
import MapKit
import Observation
import Testing
@testable import WorldGuide

@MainActor
struct GuideStoreTests {
    let source = FakeGuides()

    @Test func aGuideLoadsOnce() async {
        source.events = [.partial(PartialPlaceContent()), .complete(FakeGuides.content(audio: "https://a.example/x.mp3"))]
        let store = GuideStore(source: source)
        let place = makePlace("Tower")
        store.load(place)
        store.load(place)
        let guide = store.guide(for: place)
        #expect(await eventually { guide.phase == .ready })
        store.load(place)
        #expect(source.calls == 1)
        #expect(guide.audioURL?.absoluteString == "https://a.example/x.mp3")
        #expect(guide.text?.summary == "Short.")
    }

    @Test func onlySecurePhotosAreShown() async {
        source.events = [.complete(FakeGuides.content(photos: ["http://a.example/1.jpg", "https://a.example/2.jpg"]))]
        let store = GuideStore(source: source)
        store.load(makePlace("Tower"))
        #expect(await eventually { store.photoURL(for: makePlace("Tower")) != nil })
        #expect(store.guide(for: makePlace("Tower")).photos.map(\.url) == ["https://a.example/2.jpg"])
    }

    @Test func aListHearsAboutAPhotoThatComesLater() async {
        source.events = [.complete(FakeGuides.content(photos: ["https://a.example/1.jpg"]))]
        let store = GuideStore(source: source)
        nonisolated(unsafe) var isTold = false
        let photo = withObservationTracking { store.photoURL(for: makePlace("Tower")) } onChange: { isTold = true }
        #expect(photo == nil && !isTold)
        store.load(makePlace("Tower"))
        #expect(await eventually { isTold })
    }

    @Test func runningOutOfFreeDaysOpensThePaywall() async {
        source.error = ContentService.ContentError.freeLimitReached
        let store = GuideStore(source: source)
        var showedPaywall = false
        store.onPaywall = { showedPaywall = true }
        store.load(makePlace("Tower"))
        #expect(await eventually { showedPaywall })
        #expect(store.guide(for: makePlace("Tower")).phase == .failed(.freeDaysUsed))
    }

    @Test func aFailedGuideCanBeTriedAgain() async {
        source.error = URLError(.notConnectedToInternet)
        let store = GuideStore(source: source)
        let guide = store.guide(for: makePlace("Tower"))
        store.load(makePlace("Tower"))
        #expect(await eventually { guide.phase == .failed(.offline) })
        source.error = nil
        source.events = [.complete(FakeGuides.content())]
        store.load(makePlace("Tower"))
        #expect(await eventually { guide.phase == .ready })
    }

    @Test func aDeadConnectionIsTriedOnceMoreWithoutAWord() async {
        source.nextError = URLError(.networkConnectionLost)
        source.events = [.complete(FakeGuides.content())]
        let store = GuideStore(source: source)
        store.load(makePlace("Tower"))
        #expect(await eventually { store.guide(for: makePlace("Tower")).phase == .ready })
        #expect(source.calls == 2)
    }

    @Test func theNarrationCanComeAfterTheText() async {
        source.events = [.complete(FakeGuides.content()), .complete(FakeGuides.content(audio: "https://a.example/x.mp3"))]
        let store = GuideStore(source: source)
        let guide = store.guide(for: makePlace("Tower"))
        store.load(guide.place)
        #expect(await eventually { guide.phase == .ready && !guide.isArriving })
        #expect(guide.audioURL != nil && guide.canNarrate)
    }

    @Test func losingTheNarrationIsNotAnError() async {
        source.events = [.complete(FakeGuides.content())]
        source.error = URLError(.timedOut)
        let store = GuideStore(source: source)
        let guide = store.guide(for: makePlace("Tower"))
        store.load(guide.place)
        #expect(await eventually { !guide.isArriving && guide.phase != .loading })
        #expect(guide.phase == .ready && guide.canNarrate, "the iPhone's own voice can read it")
    }

    @Test func aGuideThatStopsHalfwayFailed() async {
        source.events = [.partial(PartialPlaceContent())]
        let store = GuideStore(source: source)
        store.load(makePlace("Tower"))
        #expect(await eventually { store.guide(for: makePlace("Tower")).phase == .failed(.unavailable) })
    }

    @Test func subscribingUnlocksWhatWasRefused() async {
        source.error = ContentService.ContentError.freeLimitReached
        let store = GuideStore(source: source)
        let guide = store.guide(for: makePlace("Tower"))
        store.load(guide.place)
        #expect(await eventually { guide.phase == .failed(.freeDaysUsed) })
        store.unlock()
        #expect(guide.phase == .idle)
    }
}

@MainActor
struct MapModelTests {
    let source = FakePlaces()

    private func region(_ latitude: Double, _ longitude: Double, span: Double = 0.02) -> MKCoordinateRegion {
        .init(center: .init(latitude: latitude, longitude: longitude), span: .init(latitudeDelta: span, longitudeDelta: span))
    }

    /// Some of the best-known places, enough that nobody misses more.
    private func sights(_ count: Int = 8, _ name: String = "Sight") -> [Place] { (1...count).map { makePlace("\(name) \($0)") } }

    private func waitABit() async { try? await Task.sleep(for: .milliseconds(500)) }

    /// Around one spot, so high and wide.
    private func shown(_ height: Double, _ width: Double) -> MKCoordinateRegion {
        .init(center: .init(latitude: 38.71, longitude: -9.14), span: .init(latitudeDelta: height, longitudeDelta: width))
    }

    @Test func movingALittleDoesNotAskAgain() async {
        source.known = [makePlace("Tower")]
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { !map.places.isEmpty })
        map.cameraSettled(on: region(38.711, -9.141))
        await waitABit()
        #expect(source.knownCalls.count == 1)
    }

    /// 30 is as many as there can be in one answer.
    @Test(arguments: [(30, 2), (5, 1)]) func zoomingInAsksAgainUnlessThereWereFewPlaces(found: Int, questions: Int) async {
        source.known = sights(found)
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14, span: 0.06))
        #expect(await eventually { !map.places.isEmpty })
        map.cameraSettled(on: region(38.71, -9.14, span: 0.01))
        #expect(await eventually { source.knownCalls.count == questions })
        await waitABit()
        #expect(source.knownCalls.count == questions)
    }

    /// Wikipedia or Google can take too long for some of them.
    @Test func aCloserLookAsksForWhatIsMissing() async {
        source.known = [makePlace("Tower")]
        source.isPart = true
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14, span: 0.06))
        #expect(await eventually { !map.places.isEmpty })
        #expect(map.problem == nil)
        source.known = sights(5)
        source.isPart = false
        map.cameraSettled(on: region(38.71, -9.14, span: 0.01))
        #expect(map.places.map(\.name) == ["Tower"], "it stays meanwhile")
        #expect(await eventually { map.places.count == 5 })
        map.cameraSettled(on: region(38.711, -9.141, span: 0.01))
        await waitABit()
        #expect(source.knownCalls.count == 2, "that's all there is")
    }

    @Test(arguments: [(Duration.seconds(60), 1, 2), (.zero, 2, 5)])
    func aSpotThatLacksSomeIsAskedAboutAgainAfterAWhile(step: Duration, questions: Int, found: Int) async {
        source.known = sights(2)
        source.isPart = true
        let map = MapModel(source: source, step: step)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { !map.places.isEmpty })
        source.known = sights(5)
        source.isPart = false
        map.cameraSettled(on: region(38.711, -9.141))
        #expect(map.places.count == 2 && map.status == .canSearch, "nothing goes away meanwhile")
        #expect(await eventually { map.places.count == found })
        await waitABit()
        map.cameraSettled(on: region(38.711, -9.14))
        await waitABit()
        #expect(source.knownCalls.count == questions && map.places.count == found)
        map.setFilter(.food)
        map.setFilter(nil)
        #expect(map.places.count == found)
        await waitABit()
        #expect(source.knownCalls.count == questions && map.places.count == found, "a chip that's turned off again changes nothing")
    }

    @Test func whatDidComeIsThereAtOnceOnTheWayBack() async {
        source.known = [makePlace("Tower")]
        source.isPart = true
        let map = MapModel(source: source, step: .zero)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { !map.places.isEmpty })
        source.known = [makePlace("Museum")]
        map.cameraSettled(on: region(38.80, -9.30))
        #expect(await eventually { map.places.map(\.name) == ["Museum"] })
        source.knownError = URLError(.notConnectedToInternet)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(map.places.map(\.name) == ["Tower"])
        #expect(await eventually { source.knownCalls.count == 3 })
        await waitABit()
        #expect(map.places.map(\.name) == ["Tower"] && map.problem == nil, "one place is better than none")
        source.knownError = nil
        source.known = sights(5)
        source.isPart = false
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { map.places.count == 5 })

        // The next answer lacks something. Where both fit, the whole one counts.
        source.known = [makePlace("Gate")]
        source.isPart = true
        map.cameraSettled(on: region(38.7165, -9.14))
        #expect(await eventually { map.places == source.known + sights(5) }, "what's known next door is in view too")
        map.cameraSettled(on: region(38.7133, -9.14))
        #expect(map.places.count == 5)
        await waitABit()
        #expect(source.knownCalls.count == 5, "nothing is missing there")
    }

    @Test func whatACloserLookBroughtStaysOnTheWayOut() async {
        source.known = sights()
        source.isPart = true
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14, span: 0.07))
        #expect(await eventually { map.places.count == 8 })
        source.known = sights(4, "Museum")
        map.cameraSettled(on: region(38.70, -9.14))
        #expect(await eventually { source.known.allSatisfy(map.places.contains) })
        map.cameraSettled(on: region(38.71, -9.14, span: 0.07))
        #expect(map.places.count == 12)
    }

    @Test func whileItIsAskedAboutAgainNobodyAsksOnceMore() async {
        let slow = SlowPlaces(), map = MapModel(source: slow, step: .zero)
        map.cameraSettled(on: region(38.71, -9.14))
        await slow.answer("known sights", sights(2), isPart: true)
        map.cameraSettled(on: region(38.711, -9.14))
        #expect(await eventually { slow.asked.count == 2 })
        map.cameraSettled(on: region(38.71, -9.14))
        await waitABit()
        #expect(slow.asked.count == 2 && map.places.count == 2)
        await slow.answer("known sights", sights(5))
        #expect(map.places.count == 5)
    }

    /// Between two spots, of which only one is known.
    @Test func whereSomeAreKnownAFailureElsewhereSaysNothing() async {
        let slow = SlowPlaces(), map = MapModel(source: slow, step: .seconds(60))
        map.cameraSettled(on: region(38.71, -9.14))
        await slow.answer("known sights", sights(1), isPart: true)
        map.cameraSettled(on: region(38.7165, -9.14))
        #expect(await eventually { slow.asked.count == 2 })
        map.cameraSettled(on: region(38.7133, -9.14))
        await slow.answer("known sights", error: URLError(.timedOut))
        #expect(map.problem == nil && map.places.count == 1)
    }

    /// The same two spots, and a tap on a chip.
    @Test func whereEnoughAreKnownAFailureElsewhereDoesNotAskGoogle() async {
        let slow = SlowPlaces(), map = MapModel(source: slow)
        map.setFilter(.museums)
        map.cameraSettled(on: region(38.71, -9.14))
        await slow.answer("known museums", sights())
        map.cameraSettled(on: region(38.7165, -9.14))
        #expect(await eventually { slow.asked.count == 2 })
        map.setFilter(nil)
        map.cameraSettled(on: region(38.7133, -9.14))
        map.setFilter(.museums)
        await slow.answer("known museums", error: URLError(.timedOut))
        #expect(slow.asked == ["known museums", "known museums"] && map.places.count == 8)
    }

    @Test func theFirstPinsAreAskedForBeforeTheMapSettles() async {
        source.known = [makePlace("Tower")]
        let map = MapModel(source: source), here = CLLocationCoordinate2D(latitude: 38.71, longitude: -9.14)
        let phone = CGSize(width: 400, height: 700)
        #expect(map.begin(at: nil, size: phone) == nil, "the phone doesn't know where it is")
        #expect(map.begin(at: here, size: .init(width: 200, height: 0)) == nil, "the screen isn't laid out")
        map.cameraSettled(on: region(39.5, -8, span: 9))   // all of Portugal, meanwhile
        #expect(source.knownCalls.isEmpty)
        #expect(map.begin(at: here, size: phone) != nil)
        #expect(await eventually { !map.places.isEmpty })
        map.cameraSettled(on: region(38.71, -9.14, span: 0.019))   // 2.1 km from top to bottom
        await waitABit()
        #expect(source.knownCalls.count == 1, "those pins were the right ones")
        map.cameraSettled(on: region(38.73, -9.14, span: 0.019))
        #expect(await eventually { source.knownCalls.count == 2 }, "but not for two kilometers on")
    }

    @Test func theFirstPinsAreOnlyAskedForOnce() async {
        source.knownError = URLError(.notConnectedToInternet)
        let map = MapModel(source: source), here = CLLocationCoordinate2D(latitude: 38.71, longitude: -9.14)
        _ = map.begin(at: here, size: .init(width: 400, height: 700))
        #expect(await eventually { map.problem != nil })
        #expect(map.begin(at: here, size: .init(width: 400, height: 500)) == nil, "the message about it made the map smaller")
        #expect(map.problem != nil && source.knownCalls.count == 1)
    }

    @Test func aMapThatOpensOnAPlaceStaysThere() {
        let map = MapModel(source: source)
        map.focus(on: makePlace("Tower"))
        #expect(map.begin(at: .init(latitude: 48.85, longitude: 2.33), size: .init(width: 400, height: 700)) == nil)
    }

    @Test func goingBackShowsWhatWasThere() async {
        source.known = [makePlace("Tower")]
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { !map.places.isEmpty })
        source.known = [makePlace("Museum")]
        map.cameraSettled(on: region(38.80, -9.30))
        #expect(await eventually { map.places.map(\.name) == ["Museum"] })
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(map.places.map(\.name) == ["Tower"] && source.knownCalls.count == 2)
    }

    // MARK: Google, which takes tokens

    @Test func onlyATapAsksGoogle() async {
        source.known = sights()
        source.places = [makePlace("Sight 1", rating: 4.5), makePlace("Small museum")]
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { map.places.count == 8 })
        #expect(map.status == nil, "enough to look at for a start")
        map.cameraSettled(on: region(38.73, -9.14))
        #expect(map.status == .canSearch, "at once, not only when the pins are here")
        #expect(await eventually { source.knownCalls.count == 2 })
        await waitABit()
        #expect(source.pinCalls.isEmpty && map.status == .canSearch)

        map.searchHere()
        #expect(map.status == .searching)
        map.searchHere()   // a second tap
        #expect(await eventually { map.places.count == 9 })
        #expect(map.places.first { $0.name == "Sight 1" }?.rating == 4.5, "one pin for each place, with what Google knows")
        #expect(map.status == nil && source.pinCalls == [nil])
        map.cameraSettled(on: region(38.732, -9.14))
        #expect(map.status == nil, "still the same area")

        map.cameraSettled(on: region(38.90, -9.14))
        #expect(map.status == .canSearch)
        #expect(await eventually { map.places.count == 8 }, "what Google found is out of sight")
        map.cameraSettled(on: region(38.73, -9.14))
        #expect(map.places.count == 9 && map.status == nil)
        await waitABit()
        #expect(source.pinCalls.count == 1, "and coming back to it costs nothing")
    }

    @Test func whereLittleIsKnownTheMapOffersToAskGoogle() async {
        source.known = [makePlace("Church")]
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(map.status == .loading)
        #expect(await eventually { map.status == .canSearch })
        #expect(map.places.count == 1 && source.pinCalls.isEmpty)
    }

    /// The map's own pins come without one, or they would cost more. So do saved places.
    @Test(arguments: [true, false]) func aPlaceFromDiscoverKeepsItsRating(isOnTheMap: Bool) async {
        source.known = isOnTheMap ? sights(3, "Museum") : []
        source.places = [makePlace("Museum 2"), makePlace("Gallery")]
        let map = MapModel(source: source), here = region(38.71, -9.14)
        if isOnTheMap { map.cameraSettled(on: here) }
        #expect(await eventually { map.places == source.known })
        map.focus(on: makePlace("Museum 2", rating: 4.7))
        #expect(map.selectedPlace?.rating == 4.7 && map.places.count == max(source.known.count, 1))
        map.cameraSettled(on: here)
        #expect(await eventually { map.status == .canSearch })
        map.searchHere()
        #expect(await eventually { map.places.contains(makePlace("Gallery")) })
        map.focus(on: makePlace("Museum 2"))
        #expect(map.selectedPlace?.rating == 4.7)
    }

    /// An event only knows its venue's name and spot, so at first that's a gray pin.
    @Test func whatGoogleKnowsAboutAVenueShows() async {
        source.places = [makePlace("Hall", types: ["live_music_venue"]), makePlace("Gallery")]
        let map = MapModel(source: source)
        map.focus(on: makePlace("Hall", types: []))
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { map.status == .canSearch })
        #expect(map.selectedPlace?.category == .other)
        map.searchHere()
        #expect(await eventually { map.selectedPlace?.category == .nightlife })
    }

    @Test func anEmptySpotSaysSoOnceGoogleWasAsked() async {
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { map.status == .canSearch })
        map.searchHere()
        #expect(await eventually { map.status == .nothingHere })
        #expect(map.problem == nil)
        map.move(to: .init(latitude: 38.71, longitude: -9.14), meters: 1_200)
        #expect(map.status == .nothingHere, "the map is there already, so nobody would say it again")
        map.move(to: .init(latitude: 48.85, longitude: 2.33), meters: 1_200)
        #expect(map.status == nil)
    }

    @Test func zoomedOutPastACityNothingIsAsked() async {
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14, span: 20))
        map.searchHere()
        await waitABit()
        #expect(source.knownCalls.isEmpty && source.pinCalls.isEmpty && map.status == .tooFarOut)
    }

    @Test func aChipForFoodAsksGoogleToo() async {
        source.known = sights()
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { !map.places.isEmpty })
        source.known = [makePlace("Famous market", types: ["restaurant"])]
        source.places = [makePlace("Ramiro", types: ["restaurant"])]
        map.setFilter(.food)
        #expect(map.status == .searching && map.places.count == 8, "the last pins stay until there are new ones")
        #expect(await eventually { Set(map.places.map(\.name)) == ["Ramiro", "Famous market"] })
        #expect(source.pinCalls == [.food] && map.status == nil)
        map.setFilter(nil)
        #expect(map.places.count == 8 && source.pinCalls.count == 1, "still known")
        map.setFilter(.food)
        #expect(map.places.count == 2 && source.pinCalls.count == 1)

        map.cameraSettled(on: region(38.80, -9.14))
        #expect(await eventually { map.places.map(\.name) == ["Famous market"] })
        #expect(source.pinCalls.count == 1 && map.status == .canSearch, "moving on is no tap")
    }

    @Test(arguments: [(8, 0), (2, 1)]) func aChipForMuseumsAsksGoogleOnlyWhenFewAreKnown(known: Int, searches: Int) async {
        source.known = sights(known, "Museum")
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { !map.places.isEmpty })
        map.setFilter(.museums)
        #expect(map.status != .canSearch && source.pinCalls.isEmpty, "it isn't clear yet")
        #expect(await eventually { source.knownCalls == [nil, .museums] && source.pinCalls.count == searches })
        #expect(await eventually { map.status == (searches == 0 ? .canSearch : nil) })
    }

    /// Two of them came as they moved the map, and that's no tap.
    @Test func aChipAsksOurServerForTheRestBeforeGoogle() async {
        source.known = sights(8, "Museum")
        let map = MapModel(source: source, step: .seconds(60))
        map.setFilter(.museums)
        map.cameraSettled(on: region(38.80, -9.14))
        #expect(await eventually { map.places.count == 8 })
        source.known = sights(2, "Museum")
        source.isPart = true
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { map.places.count == 2 })
        source.known = sights(3, "Sight")
        map.setFilter(nil)
        #expect(await eventually { map.places.count == 3 })
        source.known = sights(9, "Museum")
        map.setFilter(.museums)
        #expect(await eventually { map.places.count == 9 })
        #expect(source.pinCalls.isEmpty, "that takes tokens")

        map.setFilter(nil)
        #expect(map.places.count == 3, "nobody has asked for more of these")
        map.setFilter(.museums)
        #expect(map.places.count == 9, "that's enough to show them at once")
        await waitABit()
        #expect(source.knownCalls.count == 4, "and to wait with the rest")
    }

    /// The rest doesn't come this time either, and there are no tokens for Google.
    @Test func aSecondTapOnAChipKeepsWhatCame() async {
        source.known = sights(2, "Museum")
        source.isPart = true
        source.error = BackendFailure.limited(.monthly)
        let map = MapModel(source: source)
        map.setFilter(.museums)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { map.problem != nil })
        source.knownError = URLError(.timedOut)
        map.setFilter(nil)
        map.setFilter(.museums)
        #expect(map.places == source.known && map.status == .loading)
        #expect(await eventually { source.pinCalls.count == 2 && map.problem?.isOutOfTokens == true })
        #expect(map.places == source.known && source.knownCalls == [.museums, .museums])
    }

    /// Someone taps the chip again and moves the map a bit while our server is asked for the rest.
    @Test func lookingAroundDoesNotStartTheWaitOver() async {
        let slow = SlowPlaces(), map = MapModel(source: slow, step: .seconds(60))
        map.setFilter(.museums)
        map.cameraSettled(on: region(38.80, -9.14))
        await slow.answer("known museums", sights())
        map.cameraSettled(on: region(38.71, -9.14))
        await slow.answer("known museums", sights(2), isPart: true)
        map.setFilter(nil)
        map.setFilter(.museums)
        #expect(await eventually { slow.asked.filter { $0 == "known museums" }.count == 3 })
        map.cameraSettled(on: region(38.711, -9.14))
        #expect(map.status == .loading)
        await waitABit()
        await slow.answer("known museums", sights(3), isPart: true)
        #expect(await eventually { slow.asked.contains("Google museums") } && map.status == .searching, "that was the answer to the tap")
    }

    @Test func withoutTokensTheKnownPlacesStay() async {
        source.known = sights()
        source.error = BackendFailure.limited(.monthly)
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { !map.places.isEmpty })
        map.cameraSettled(on: region(38.73, -9.14))
        map.searchHere()
        #expect(await eventually { map.problem?.isOutOfTokens == true })
        #expect(map.places.count == 8 && map.status == nil)
        map.cameraSettled(on: region(38.731, -9.14))
        #expect(map.problem != nil, "the message made the map smaller")
        map.cameraSettled(on: region(38.90, -9.14))
        #expect(await eventually { map.problem == nil })
        map.cameraSettled(on: region(38.73, -9.14))
        #expect(map.problem == nil && map.status == .canSearch, "that was then")

        map.searchHere()
        #expect(await eventually { map.problem != nil })
        source.error = nil
        source.places = [makePlace("Small museum")]
        map.allowSearches()
        #expect(map.problem == nil && map.status == .canSearch)
        map.searchHere()
        #expect(await eventually { map.places.count == 9 })
    }

    // MARK: Lists and routes

    @Test func aListStaysOnTheMapUntilClosed() async {
        source.known = [makePlace("Tower")]
        let map = MapModel(source: source)
        map.show([makePlace("Museum")], named: "Trip")
        map.cameraSettled(on: region(38.71, -9.14))
        map.searchHere()
        await waitABit()
        #expect(map.places.map(\.name) == ["Museum"] && source.knownCalls.isEmpty && source.pinCalls.isEmpty && map.status == nil)
        map.focus(on: makePlace("Museum"))
        #expect(map.shownList != nil && map.selectedPlace?.name == "Museum", "one of its own places")
        map.closeList()
        #expect(await eventually { map.places.map(\.name) == ["Tower"] })
    }

    @Test func aRouteHasTheMapToItselfUntilItEnds() async {
        source.known = [makePlace("Tower")]
        let map = MapModel(source: source)
        let museum = makePlace("Museum"), here = CLLocationCoordinate2D(latitude: 38.70, longitude: -9.15)
        let walk = TravelOption.straight(here, museum.coordinate, by: .walk), tram = TravelOption.straight(here, museum.coordinate, by: .transit)
        map.startRoute(to: museum, using: walk, others: [walk, tram])
        map.cameraSettled(on: region(38.71, -9.14))
        await waitABit()
        #expect(source.knownCalls.isEmpty && map.cameraRequest != nil)
        map.switchRoute(to: tram)
        #expect(map.route?.option.mode == .transit && map.route?.options.count == 2)
        map.focus(on: museum)
        #expect(map.route != nil, "looking at where it goes doesn't end it")
        map.endRoute()
        #expect(await eventually { map.places.contains(makePlace("Tower")) })
        #expect(map.route == nil)
    }

    /// It's there before the tap on a chip has an answer. Google takes tokens, so nobody is asked when it closes, maybe elsewhere.
    @Test(arguments: [true, false]) func aListOrRouteEndsWhatAChipHasBegun(isList: Bool) async {
        let slow = SlowPlaces(), map = MapModel(source: slow), museum = makePlace("Museum")
        map.cameraSettled(on: region(38.71, -9.14))
        await slow.answer("known sights", [museum])
        map.setFilter(.museums)
        #expect(await eventually { slow.asked.count == 2 })
        let walk = TravelOption.straight(.init(latitude: 38.70, longitude: -9.15), museum.coordinate, by: .walk)
        if isList { map.show([museum], named: "Trip") } else { map.startRoute(to: museum, using: walk, others: [walk]) }
        await slow.answer("known museums", [museum])
        if isList { map.closeList() } else { map.endRoute() }
        await waitABit()
        #expect(slow.asked == ["known sights", "known museums"] && map.places == [museum] && map.status == .canSearch)
    }

    @Test func turningThePhoneBringsTheChosenPlaceOrRouteBack() {
        let map = MapModel(source: source)
        map.showChosenAgain()
        #expect(map.cameraRequest == nil, "nothing is chosen, so the map stays where it is")
        let museum = makePlace("Museum")
        map.focus(on: museum)
        map.cameraRequest = nil
        map.showChosenAgain()
        #expect(map.cameraRequest?.region.center.latitude == museum.coordinate.latitude)
        let walk = TravelOption.straight(CLLocationCoordinate2D(latitude: 38.70, longitude: -9.15), museum.coordinate, by: .walk)
        map.startRoute(to: museum, using: walk, others: [walk])
        map.cameraRequest = nil
        map.showChosenAgain()
        #expect(map.cameraRequest != nil)
    }

    /// MapKit says "by the user" each time. The numbers are what a simulated iPhone showed.
    @Test func onlyPeopleMoveTheMap() {
        let map = MapModel(source: source)
        func isMoved(to latitude: Double, _ longitude: Double, height: Double, width: Double) -> Bool {
            let spot = MKCoordinateRegion(center: .init(latitude: latitude, longitude: longitude),
                                          span: .init(latitudeDelta: height, longitudeDelta: width))
            defer { map.cameraSettled(on: spot) }
            return map.isMoved(to: spot)
        }
        #expect(!isMoved(to: 28.3670, -95.7856, height: 72.6, width: 61.3), "a whole country, until the phone knows where it is")
        _ = map.begin(at: .init(latitude: 38.7110, longitude: -9.1398), size: .init(width: 402, height: 519))
        #expect(!isMoved(to: 38.7110, -9.1398, height: 0.0153, width: 0.0138), "there it is")
        #expect(isMoved(to: 38.7084, -9.1316, height: 0.0167, width: 0.0138), "dragged")
        #expect(!isMoved(to: 38.7106, -9.1316, height: 0.0158, width: 0.0138), "a message above the map went away")
        #expect(!isMoved(to: 38.7084, -9.1316, height: 0.0167, width: 0.0299), "the phone is being turned")
        #expect(!isMoved(to: 38.7089, -9.1328, height: 0.0063, width: 0.0233), "and lies on its side")
        #expect(isMoved(to: 38.7089, -9.1328, height: 0.0031, width: 0.0117), "zoomed in")
        #expect(isMoved(to: 38.7089, -9.1328, height: 0.0063, width: 0.0233), "zoomed out")
        map.move(to: .init(latitude: 41.9028, longitude: 12.4964), meters: 5_000)
        #expect(!isMoved(to: 41.9031, 12.4964, height: 0.0726, width: 0.0603), "the app went to Rome")
        #expect(isMoved(to: 41.9031, 12.5264, height: 0.0726, width: 0.0603), "dragged there")
    }

    @Test func aFailureIsShownAndClears() async {
        source.knownError = URLError(.timedOut)
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { map.problem == .unavailable })
        map.cameraSettled(on: region(38.80, -9.30))
        #expect(map.problem != nil, "the message doesn't flash while the map moves")
        source.knownError = BackendFailure.limited(.daily)
        map.reload()
        #expect(await eventually { map.problem == .limited(.daily) })
        source.knownError = nil
        source.known = [makePlace("Tower")]
        map.reload()
        #expect(await eventually { map.problem == nil && !map.places.isEmpty })
    }

    /// Someone has looked closely, has no connection any more and taps the arrow. MapKit fits what the arrow asks for into the room
    /// there is, without the card about the failure and then with it. That can be about as much as someone had looked at before,
    /// and the places from then are known. Simulated iPhones showed the first three: with usual text, with the largest, and on
    /// its side. The last is worked out for an iPhone SE.
    @Test(arguments: [((0.0167, 0.0138), (0.0130, 0.0138)), ((0.0167, 0.0138), (0.0108, 0.0146)),
                      ((0.0108, 0.0403), (0.0108, 0.0147)), ((0.0120, 0.0138), (0.0108, 0.0190))])
    func theCardAboutAFailureStays(all: (Double, Double), left: (Double, Double)) async {
        let map = MapModel(source: source), all = shown(all.0, all.1), left = shown(left.0, left.1)
        source.known = sights(2)
        map.cameraSettled(on: shown(all.span.latitudeDelta * 0.6, all.span.longitudeDelta * 0.6))
        #expect(await eventually { !map.places.isEmpty })
        source.knownError = URLError(.notConnectedToInternet)
        map.move(to: all.center, meters: 1_200)
        map.cameraSettled(on: all)
        #expect(await eventually { map.problem != nil })
        for region in [left, all, left] {
            map.cameraSettled(on: region)
            await waitABit()
            #expect(map.problem != nil && source.knownCalls.count == 2, "that isn't a move")
        }
        source.knownError = nil
        map.cameraSettled(on: .init(center: .init(latitude: 38.72, longitude: -9.14), span: left.span))
        #expect(await eventually { map.problem == nil }, "that was one")
    }

    @Test func withTheCardThereTheArrowStillLeadsHome() async {
        source.known = sights()
        let map = MapModel(source: source), home = shown(0.0167, 0.0138)
        map.cameraSettled(on: home)
        #expect(await eventually { map.places.count == 8 })
        source.knownError = URLError(.timedOut)
        map.cameraSettled(on: region(38.76, -9.14))
        #expect(await eventually { map.problem != nil })
        map.move(to: home.center, meters: 1_200)
        await waitABit()
        #expect(source.knownCalls.count == 2, "it doesn't ask about the spot that the map leaves")
        map.cameraSettled(on: shown(0.0130, 0.0138))
        #expect(await eventually { map.problem == nil && map.places.count == 8 })
    }

    /// The app was opened without a connection, for example. The map is there already, so it may not even come to rest again.
    @Test func afterAFailureTheArrowAsksAgain() async {
        source.knownError = URLError(.notConnectedToInternet)
        let map = MapModel(source: source), all = shown(0.0167, 0.0138)
        map.cameraSettled(on: all)
        #expect(await eventually { map.problem != nil })
        map.move(to: all.center, meters: 1_200)
        #expect(await eventually { source.knownCalls.count == 2 })
        map.cameraSettled(on: shown(0.0130, 0.0138))
        await waitABit()
        #expect(map.problem != nil && source.knownCalls.count == 2, "once for each tap")
        source.knownError = nil
        source.known = sights()
        map.move(to: all.center, meters: 1_200)
        #expect(map.problem != nil, "it doesn't flash")
        #expect(await eventually { map.problem == nil && map.places.count == 8 })
    }

    /// In, in at a corner, out, north, and east. Each is the part of the free map that's in view then.
    @Test(arguments: [(0.17...0.83, 0.17...0.83), (0...0.6, 0...0.6), (-0.15...1.35, -0.15...1.35), (0...1, -0.3...0.7), (0.3...1.3, 0...1)])
    func withTheCardThereAMoveStillCounts(x: ClosedRange<Double>, y: ClosedRange<Double>) async {
        func part(_ x: ClosedRange<Double>, _ y: ClosedRange<Double>, of all: MKCoordinateRegion) -> MKCoordinateRegion {
            let height = all.span.latitudeDelta, width = all.span.longitudeDelta
            return .init(center: .init(latitude: all.center.latitude + height * (0.5 - (y.lowerBound + y.upperBound) / 2),
                                       longitude: all.center.longitude + width * ((x.lowerBound + x.upperBound) / 2 - 0.5)),
                         span: .init(latitudeDelta: height * (y.upperBound - y.lowerBound), longitudeDelta: width * (x.upperBound - x.lowerBound)))
        }
        source.knownError = URLError(.timedOut)
        let map = MapModel(source: source), free = shown(0.0130, 0.0138)
        map.move(to: free.center, meters: 1_200)
        map.cameraSettled(on: shown(0.0167, 0.0138))
        #expect(await eventually { map.problem != nil })
        map.cameraSettled(on: free)
        source.knownError = nil
        source.known = sights()
        map.cameraSettled(on: part(x, y, of: free))
        #expect(await eventually { map.problem == nil && map.places.count == 8 })
        #expect(source.knownCalls.count == 2)
    }

    /// Where the app has sent the map, it also comes to rest when a place's card opens.
    @Test func aPlacesCardIsAChanceToAskForTheRest() async {
        source.known = sights()
        source.isPart = true
        let map = MapModel(source: source, step: .zero), all = shown(0.0167, 0.0138)
        map.move(to: all.center, meters: 1_200)
        map.cameraSettled(on: all)
        #expect(await eventually { !map.places.isEmpty })
        map.selectedID = map.places[0].id
        map.cameraSettled(on: shown(0.0120, 0.0138))
        #expect(await eventually { source.knownCalls.count == 2 })
    }

    @Test func aFailureStaysUntilTheNextAnswer() async {
        source.knownError = URLError(.timedOut)
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { map.problem != nil })
        source.knownError = nil
        source.known = [makePlace("Tower")]
        map.cameraSettled(on: region(38.72, -9.14))
        #expect(map.problem != nil, "it doesn't flash")
        #expect(await eventually { map.problem == nil && map.places == source.known })
        #expect(source.knownCalls.count == 2)
    }

    @Test func tryingAgainAsksGoogleAgain() async {
        source.known = sights()
        source.error = URLError(.timedOut)
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { !map.places.isEmpty })
        map.searchHere()
        #expect(await eventually { map.problem == .unavailable })
        source.error = nil
        source.places = [makePlace("Small museum")]
        map.reload()
        #expect(await eventually { map.places.count == 9 && map.problem == nil })
        #expect(source.pinCalls.count == 2 && source.knownCalls.count == 1)
    }

    /// They had moved on before Google could answer, and nothing came there either.
    @Test func tryingAgainIsNoSearchForWhatFailedElsewhere() async {
        source.known = sights()
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { !map.places.isEmpty })
        source.error = URLError(.timedOut)
        source.knownError = URLError(.timedOut)
        map.searchHere()
        map.cameraSettled(on: region(38.80, -9.14))
        #expect(await eventually { source.knownCalls.count == 2 && map.problem != nil })
        source.error = nil
        source.knownError = nil
        map.reload()
        #expect(await eventually { source.knownCalls.count == 3 && map.problem == nil })
        await waitABit()
        #expect(source.pinCalls.count == 1, "that takes tokens")
    }

    /// The museum is close to the edge, where the card was. The arrow is another way to try again.
    @Test(arguments: [true, false]) func tryingAgainIsAboutTheWholeMap(withTheArrow: Bool) async {
        source.known = [makePlace("Museum", latitude: 38.702)]
        source.leavesOutWhatIsFar = true
        source.knownError = URLError(.timedOut)
        let map = MapModel(source: source), all = shown(0.0167, 0.0138)
        map.move(to: all.center, meters: 1_200)
        map.cameraSettled(on: all)
        #expect(await eventually { map.problem != nil })
        map.cameraSettled(on: shown(0.0130, 0.0138))
        source.knownError = nil
        if withTheArrow { map.move(to: all.center, meters: 1_200) } else { map.reload() }
        #expect(await eventually { map.places == source.known })
    }

    /// Wikipedia can be out of reach while Google isn't.
    @Test func whatGoogleFindsShowsWithoutTheKnownPlaces() async {
        source.knownError = BackendFailure.refused(502, code: "places_unavailable")
        source.places = [makePlace("Ramiro", types: ["restaurant"])]
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { map.problem != nil })
        map.setFilter(.food)
        #expect(await eventually { map.places.map(\.name) == ["Ramiro"] && map.problem == nil })
    }
}

@MainActor
struct SuggestionsModelTests {
    let source = FakePlaces(), slow = SlowPlaces()
    let lisbon = CLLocationCoordinate2D(latitude: 38.71, longitude: -9.14), paris = CLLocationCoordinate2D(latitude: 48.85, longitude: 2.33)
    let tower = makePlace("Tower"), square = makePlace("Square"), ramiro = makePlace("Ramiro")
    /// As many as someone needs who has asked for that kind of place.
    let enough = ["Tower", "Bridge", "Gate", "Museum"].map { makePlace($0) }
    let noAnswer = BackendFailure.refused(502, code: "places_unavailable")

    @Test func eachRowLoadsOnceAndComesBackInstantly() async {
        source.known = [makePlace("Tower")]
        let discover = SuggestionsModel(source: source)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.loadAll([.food, .drinks])
        await discover.loadAll([.food, .drinks])
        #expect(Set(source.knownCalls) == [.food, .drinks] && source.knownCalls.count == 2)
        #expect(discover.cityName == "Lisbon")
        let visit = discover.visit
        discover.explore(.init(latitude: 48.85, longitude: 2.33), named: "Paris, France")
        #expect(discover.rows.isEmpty && discover.visit != visit)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        #expect(discover.rows == [.food: .loaded(source.known), .drinks: .loaded(source.known)], "at once")
        discover.load(.food)
        #expect(source.knownCalls.count == 2, "the city's rows were kept")
        #expect(source.popularCalls.isEmpty, "nobody has tapped for more")
    }

    @Test func aTapBringsGooglesPlacesBehindTheKnownOnes() async {
        source.known = [makePlace("Tower"), makePlace("Bridge")]
        source.places = [makePlace("Gate", rating: 4.9), makePlace("Bridge", rating: 4.6)]
        let discover = SuggestionsModel(source: source)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        discover.search(.sightseeing)
        discover.load(.sightseeing)
        discover.search(.sightseeing)
        #expect(discover.searches.isEmpty && source.popularCalls.isEmpty, "the row isn't here yet")
        await discover.loadAll([.sightseeing])
        #expect(discover.searches[.sightseeing] == nil)
        discover.search(.sightseeing)
        discover.search(.sightseeing)   // a second tap
        #expect(discover.searches[.sightseeing] == .running)
        #expect(await eventually { discover.searches[.sightseeing] == .done })
        let places = discover.allPlaces(for: [.sightseeing])
        #expect(places.map(\.name) == ["Tower", "Bridge", "Gate"] && places.map(\.rating) == [nil, 4.6, 4.9])

        discover.explore(.init(latitude: 48.85, longitude: 2.33), named: "Paris, France")
        #expect(discover.searches.isEmpty)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        #expect(discover.searches == [.sightseeing: .done] && discover.allPlaces(for: [.sightseeing]).count == 3)
        discover.search(.sightseeing)
        #expect(source.popularCalls.count == 1)
    }

    @Test func aPlanAsksGoogleWhereFewPlacesAreKnown() async {
        source.known = [makePlace("Tower"), makePlace("Bridge"), makePlace("Gate")]
        source.places = [makePlace("Ramiro")]
        let discover = SuggestionsModel(source: source)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.loadEnough([.food])
        #expect(source.popularCalls == [.food] && discover.allPlaces(for: [.food]).count == 4)
        source.known.append(makePlace("Museum"))
        await discover.loadEnough([.food, .sightseeing])
        #expect(source.popularCalls == [.food], "four are enough, and food was asked for already")
    }

    /// Wikipedia can take many seconds. A page shows what comes later, but a plan can't.
    @Test func withEnoughPlacesOnlyAPlanWaitsForTheRest() async {
        let discover = SuggestionsModel(source: slow, step: .zero)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        discover.load(.food)
        await slow.answer("known food", enough, isPart: true)
        var isPageReady = false, isPlanReady = false
        Task { await discover.loadEnough([.food]); isPageReady = true }
        Task { await discover.loadEnough([.food], isForPlan: true); isPlanReady = true }
        #expect(await eventually { isPageReady && slow.asked.count == 2 })
        discover.search(.food)
        await slow.answer("Google food", [ramiro])
        #expect(discover.allPlaces(for: [.food]) == enough + [ramiro] && discover.searches[.food] == .done)
        #expect(!isPlanReady)
        await slow.answer("known food", enough + [square])
        #expect(await eventually { isPlanReady })
        #expect(discover.allPlaces(for: [.food]) == enough + [square, ramiro])
        #expect(slow.asked == ["known food", "known food", "Google food"])
    }

    /// In a city where nobody has looked lately, the best-known place can be missing at first, and another one for minutes.
    /// Each message to the planner comes by here.
    @Test(arguments: [(Duration.seconds(60), 3), (.zero, 4)]) func aPlanWaitsForTwoAnswersAtMost(step: Duration, questions: Int) async {
        let discover = SuggestionsModel(source: slow, step: step)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        var plans = 0
        func plan() { Task { await discover.loadEnough([.food, .drinks], isForPlan: true); plans += 1 } }
        plan()
        await slow.answer("known food", enough, isPart: true)
        await slow.answer("known drinks", enough)
        #expect(await eventually { slow.asked.count == 3 } && plans == 0)
        await slow.answer("known food", [square] + enough, isPart: true)
        #expect(await eventually { plans == 1 })
        plan()
        #expect(await eventually { plans == 2 }, "it's here at once, also when a question is on its way again")
        await slow.settle()
        #expect(slow.asked.count == questions && discover.rows[.food] == .loaded([square] + enough))
    }

    /// The row was in view twice before, and lacked something both times.
    @Test func theFirstPlanAsksOnceMoreWhateverCameBefore() async {
        let discover = SuggestionsModel(source: slow)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        for _ in 1...2 {
            discover.load(.food, atOnce: true)
            await slow.answer("known food", enough, isPart: true)
        }
        var isReady = false
        Task { await discover.loadEnough([.food], isForPlan: true); isReady = true }
        #expect(await eventually { slow.asked.count == 3 } && !isReady)
        await slow.answer("known food", [square] + enough, isPart: true)
        #expect(await eventually { isReady })
        #expect(slow.asked.count == 3 && discover.rows[.food] == .loaded([square] + enough))
    }

    /// Without a connection there was nothing to wait for. After a time-out there was, and also when our server says that it
    /// couldn't get them. Then the next message to the planner takes what's there.
    @Test(arguments: [[URLError(.notConnectedToInternet), URLError(.notConnectedToInternet), nil],
                      [URLError(.notConnectedToInternet), BackendFailure.refused(502, code: "places_unavailable")],
                      [URLError(.timedOut)]] as [[(any Error)?]])
    func afterALostConnectionTheNextPlanWaits(errors: [(any Error)?]) async {
        let discover = SuggestionsModel(source: slow, step: .seconds(60))
        discover.explore(lisbon, named: "Lisbon, Portugal")
        discover.load(.food)
        await slow.answer("known food", enough, isPart: true)
        var plans = 0
        func plan() { Task { await discover.loadEnough([.food], isForPlan: true); plans += 1 } }
        for (before, error) in errors.enumerated() {
            plan()
            #expect(await eventually { slow.asked.count == before + 2 })
            await slow.settle()
            #expect(plans == before)
            await slow.answer("known food", [square] + enough, isPart: true, error: error)
            #expect(await eventually { plans == before + 1 })
        }
        plan()
        #expect(await eventually { plans == errors.count + 1 })
        #expect(slow.asked.count == errors.count + 1)
    }

    /// By itself, after a pause each time.
    @Test func aPageThatStaysOpenGetsTheRest() async {
        let discover = SuggestionsModel(source: slow, step: .milliseconds(50))
        discover.explore(lisbon, named: "Lisbon, Portugal")
        var isOver = false
        Task { await discover.loadEnough([.food]); await discover.loadRest(.food); isOver = true }
        await slow.answer("known food", enough, isPart: true)
        await slow.answer("known food", error: noAnswer)
        #expect(discover.rows[.food] == .loaded(enough) && !isOver)
        await slow.answer("known food", enough + [square])
        #expect(await eventually { isOver })
        #expect(discover.rows[.food] == .loaded(enough + [square]) && slow.asked.count == 3)
    }

    /// Google's places would move down under someone's eyes.
    @Test func onceGooglesPlacesAreThereAPageAsksForNoMore() async {
        source.known = [tower]
        source.isPart = true
        source.places = [ramiro]
        let discover = SuggestionsModel(source: source, step: .milliseconds(50))
        discover.explore(lisbon, named: "Lisbon, Portugal")
        var isOver = false
        let page = Task { await discover.loadEnough([.food]); await discover.loadRest(.food); isOver = true }
        #expect(await eventually { isOver })
        #expect(source.knownCalls.count == 1 && discover.allPlaces(for: [.food]) == [tower, ramiro])
        page.cancel()
    }

    @Test func aPlanIsForTheCityTheyPickedMeanwhile() async {
        let discover = SuggestionsModel(source: slow)
        discover.explore(paris, named: "Paris, France")
        for _ in 1...2 {
            discover.load(.food, atOnce: true)
            await slow.answer("known food", enough, isPart: true)
        }
        discover.explore(lisbon, named: "Lisbon, Portugal")
        var isReady = false
        Task { await discover.loadEnough([.food, .drinks], isForPlan: true); isReady = true }
        #expect(await eventually { slow.asked.count == 4 })
        discover.explore(paris, named: "Paris, France")
        await slow.answer("known food", [ramiro])
        await slow.answer("known drinks", [ramiro])
        #expect(!isReady, "some are still missing there")
        await slow.answer("known food", enough + [square])
        await slow.answer("known drinks", enough)
        #expect(await eventually { isReady })
        #expect(discover.allPlaces(for: [.food]) == enough + [square] && slow.asked.count == 6)
        #expect(slow.asked.allSatisfy { $0.hasPrefix("known") }, "enough are known there")
    }

    /// They went back to a city that has had its plan.
    @Test func aPlanThatMovesOnAsksForNothingTwice() async {
        let discover = SuggestionsModel(source: slow, step: .seconds(60))
        discover.explore(paris, named: "Paris, France")
        var plans = 0
        func plan() { Task { await discover.loadEnough([.food], isForPlan: true); plans += 1 } }
        plan()
        for _ in 1...2 { await slow.answer("known food", enough, isPart: true) }
        #expect(await eventually { plans == 1 })
        discover.explore(lisbon, named: "Lisbon, Portugal")
        plan()
        #expect(await eventually { slow.asked.count == 3 })
        discover.explore(paris, named: "Paris, France")
        await slow.answer("known food", [ramiro], isPart: true)
        #expect(await eventually { plans == 2 })
        #expect(slow.asked.count == 3 && discover.allPlaces(for: [.food]) == enough)
    }

    /// The row of a kind that didn't come can come into view while the plan still waits for another kind, or for Google.
    @Test func aPlanWaitsForWhatIsAskedForAgain() async {
        let discover = SuggestionsModel(source: slow)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        var isReady = false
        Task { await discover.loadEnough([.food, .drinks], isForPlan: true); isReady = true }
        await slow.answer("known food", error: noAnswer)
        discover.load(.food)
        await slow.answer("known drinks", enough)
        #expect(!isReady && slow.asked.count == 3, "Google needn't be asked yet")
        await slow.answer("known food", error: noAnswer)
        #expect(await eventually { slow.asked.last == "Google food" })
        discover.load(.food)
        await slow.answer("Google food", error: noAnswer)
        #expect(!isReady)
        await slow.answer("known food", enough)
        #expect(await eventually { isReady })
        #expect(slow.asked.count == 5 && discover.rows[.food] == .loaded(enough))
    }

    /// The same, while the plan waits for the rest of another kind.
    @Test func aPlanAsksGoogleOnlyOnceTheFreeAnswersAreHere() async {
        let discover = SuggestionsModel(source: slow)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        var isReady = false
        Task { await discover.loadEnough([.food, .drinks], isForPlan: true); isReady = true }
        await slow.answer("known food", error: noAnswer)
        await slow.answer("known drinks", enough, isPart: true)
        #expect(await eventually { slow.asked.count == 3 })
        discover.load(.food)
        await slow.answer("known drinks", enough + [square])
        #expect(!isReady && slow.asked.count == 4)
        await slow.answer("known food", enough)
        #expect(await eventually { isReady })
        #expect(slow.asked == ["known food", "known drinks", "known drinks", "known food"], "Google takes tokens")
    }

    /// Also when they have picked another city since. Neither Google where nothing is known, nor for the rest. In another city, the
    /// same goes for a plan that was stopped.
    @Test(arguments: [(false, 0, false), (true, 0, false), (false, 4, false), (true, 4, false), (true, 0, true), (true, 4, true)])
    func whoeverLeavesAsksForNothingMore(isElsewhere: Bool, known: Int, isForPlan: Bool) async {
        let discover = SuggestionsModel(source: slow, step: .zero)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        var isOver = false
        let page = Task {
            await discover.loadEnough([.food], isForPlan: isForPlan)
            if !isForPlan { await discover.loadRest(.food) }
            isOver = true
        }
        #expect(await eventually { slow.asked.count == 1 })
        page.cancel()
        if isElsewhere { discover.explore(paris, named: "Paris, France") }
        await slow.answer("known food", Array(enough.prefix(known)), isPart: true)
        #expect(await eventually { isOver })
        #expect(slow.asked == ["known food"])
    }

    /// Whoever taps Stop may want to add something, and needn't wait again then.
    @Test func whatAStoppedPlanLacksIsThereForTheNext() async {
        let discover = SuggestionsModel(source: slow, step: .seconds(60))
        discover.explore(lisbon, named: "Lisbon, Portugal")
        var isOver = false, isReady = false
        let stopped = Task { await discover.loadEnough([.food, .drinks], isForPlan: true); isOver = true }
        #expect(await eventually { slow.asked.count == 2 })
        stopped.cancel()
        await slow.answer("known food", enough, isPart: true)
        await slow.answer("known drinks", [ramiro], isPart: true)
        await slow.answer("known food", enough + [square])
        await slow.answer("known drinks", [ramiro])
        #expect(await eventually { isOver })
        #expect(slow.asked.count == 4, "Google takes tokens, and nobody gets this plan")
        Task { await discover.loadEnough([.food], isForPlan: true); isReady = true }
        #expect(await eventually { isReady })
        #expect(discover.allPlaces(for: [.food]) == enough + [square] && slow.asked.count == 4)
    }

    @Test func whereTheKnownPlacesDidNotComeAPlanAsksGoogle() async {
        source.knownError = noAnswer
        source.places = [ramiro]
        let discover = SuggestionsModel(source: source, step: .zero)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.loadEnough([.food])
        #expect(discover.rows[.food] == .loaded([ramiro]) && discover.searches[.food] == .done)
        #expect(source.knownCalls == [.food], "asking twice in a row only takes longer")
        source.knownError = nil
        source.known = [tower]
        await discover.loadAll([.food])
        #expect(discover.allPlaces(for: [.food]) == [tower, ramiro], "they still come when they can")
        #expect(source.popularCalls == [.food] && discover.searches[.food] == .done)
    }

    /// Google can't be reached without a connection either. And after a lot of questions at once, the known places come a
    /// minute later, and take no tokens. Only a plan can't wait that long.
    @Test(arguments: [(URLError(.notConnectedToInternet), 0), (BackendFailure.limited(.tooFast), 1)] as [(any Error, Int)])
    func someFailuresAreNoReasonToAskGoogle(error: any Error, forAPlan: Int) async {
        source.knownError = error
        source.places = [ramiro]
        let discover = SuggestionsModel(source: source)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.loadEnough([.food])
        #expect(discover.rows[.food] == .failed(PlacesProblem(error)) && source.popularCalls.isEmpty)
        var isOver = false
        let page = Task { await discover.loadRest(.food); isOver = true }
        #expect(await eventually { isOver }, "it has a button to try again")
        page.cancel()
        await discover.loadEnough([.food], isForPlan: true)
        #expect(source.popularCalls.count == forAPlan && discover.allPlaces(for: [.food]).count == forAPlan)
    }

    /// Someone went back to Discover while Google was looking, and the row there asked again.
    @Test func whatGoogleFoundStaysWhenTheKnownPlacesFailAgain() async {
        let discover = SuggestionsModel(source: slow)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        Task { await discover.loadEnough([.food]) }
        await slow.answer("known food", error: noAnswer)
        #expect(await eventually { slow.asked.count == 2 })
        discover.load(.food)
        await slow.answer("Google food", [ramiro])
        await slow.answer("known food", error: noAnswer)
        #expect(discover.rows[.food] == .loaded([ramiro]) && discover.searches[.food] == .done)
    }

    /// By a tap on "Try again", or because the row comes back into view.
    @Test(arguments: [(true, 1), (true, 4), (false, 4)])
    func anotherTryForgetsThatGoogleDidNotAnswerEither(isTap: Bool, count: Int) async {
        source.knownError = noAnswer
        source.error = noAnswer
        let discover = SuggestionsModel(source: source)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.loadEnough([.food])
        #expect(discover.rows[.food] == .failed(.unanswered) && discover.searches[.food] == .failed(.unanswered))
        source.knownError = nil
        source.known = Array(enough.prefix(count))
        if isTap { discover.retry([.food]) }
        await discover.loadAll([.food])
        #expect(discover.rows[.food] == .loaded(source.known) && discover.searches[.food] == nil, "nobody has asked for more")
    }

    /// There were enough places before. Someone tapped for more, and has no tokens left.
    @Test func whatATapWasToldStaysWhenTheRestComes() async {
        let discover = SuggestionsModel(source: slow)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        discover.load(.food)
        await slow.answer("known food", enough, isPart: true)
        discover.search(.food)
        await slow.answer("Google food", error: BackendFailure.limited(.monthly))
        await slow.answer("known food", enough + [square])
        #expect(discover.rows[.food] == .loaded(enough + [square]) && discover.searches[.food] == .failed(.limited(.monthly)))
    }

    /// Wikipedia or Google can take too long for some of them.
    @Test func aRowWithOnlySomePlacesIsAskedForAgain() async {
        let row = [Interest.sightseeing]
        source.known = [tower]
        source.isPart = true
        let discover = SuggestionsModel(source: source, step: .zero)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.loadAll(row)
        #expect(discover.rows == [.sightseeing: .loaded([tower])])
        source.knownError = URLError(.timedOut)
        await discover.loadAll(row)
        #expect(discover.rows == [.sightseeing: .loaded([tower])], "one place is better than none")
        source.knownError = nil
        discover.explore(.init(latitude: 48.85, longitude: 2.33), named: "Paris, France")
        discover.explore(lisbon, named: "Lisbon, Portugal")
        #expect(discover.rows == [.sightseeing: .loaded([tower])], "at once")

        source.places = [makePlace("Gate")]
        discover.search(.sightseeing)
        #expect(await eventually { discover.searches[.sightseeing] == .done })
        #expect(discover.allPlaces(for: row).map(\.name) == ["Tower", "Gate"] && source.knownCalls.count == 3)
        source.known = [tower, makePlace("Bridge")]
        source.isPart = false
        await discover.loadAll(row)
        #expect(discover.allPlaces(for: row).map(\.name) == ["Tower", "Bridge", "Gate"])
        await discover.loadAll(row)
        #expect(source.knownCalls.count == 4 && source.popularCalls.count == 1 && discover.searches[.sightseeing] == .done)
    }

    /// Rows come into view all the time.
    @Test func aRowThatLacksSomeWaitsAWhileUnlessSomeoneNeedsMore() async {
        let row = [Interest.sightseeing]
        source.known = enough
        source.isPart = true
        let discover = SuggestionsModel(source: source, step: .seconds(60))
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.loadAll(row)
        await discover.loadAll(row)
        await discover.loadEnough(row)   // which doesn't wait for more than enough
        try? await Task.sleep(for: .milliseconds(100))
        #expect(source.knownCalls.count == 1 && discover.rows == [.sightseeing: .loaded(enough)])
        discover.retry(row)   // the page was pulled down
        await discover.loadAll(row)
        #expect(source.knownCalls.count == 2)

        discover.explore(paris, named: "Paris, France")
        source.known = [tower]
        await discover.loadAll(row)
        #expect(source.knownCalls.count == 3)
        source.known = enough
        await discover.loadEnough(row)
        #expect(source.knownCalls.count == 4 && source.popularCalls.isEmpty, "before Google, which takes tokens")
        source.known = [tower]
        source.places = [ramiro]
        for _ in 1...3 { await discover.loadEnough([.food]) }
        #expect(source.knownCalls.count == 5 && source.popularCalls == [.food], "there's nobody else to ask")

        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.loadAll(row)
        #expect(source.knownCalls.count == 5)
        source.isPart = false
        discover.retry(row)
        await discover.loadAll(row)
        discover.retry(row)
        await discover.loadAll(row)
        #expect(source.knownCalls.count == 6, "that's all there is")
    }

    /// Someone taps for more, and looks at another city before Google has answered.
    @Test(arguments: [true, false]) func whatGoogleSaysStillCountsWhenTheyComeBack(isFound: Bool) async {
        let discover = SuggestionsModel(source: slow)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        discover.load(.food)
        await slow.answer("known food", [tower])
        discover.search(.food)
        discover.explore(paris, named: "Paris, France")
        #expect(discover.searches.isEmpty)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        #expect(discover.searches == [.food: .running])
        discover.search(.food)
        await slow.answer("Google food", [ramiro], error: isFound ? nil : noAnswer)
        #expect(discover.allPlaces(for: [.food]) == (isFound ? [tower, ramiro] : [tower]))
        #expect(discover.searches[.food] == (isFound ? .done : .failed(.unanswered)))
        #expect(slow.asked == ["known food", "Google food"], "another tap costs nothing")
    }

    @Test func whatComesAfterTheyCameBackStillCounts() async {
        let discover = SuggestionsModel(source: slow, step: .zero)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        discover.load(.food)
        await slow.answer("known food", [tower], isPart: true)
        discover.load(.food)
        #expect(await eventually { slow.asked.count == 2 })
        discover.explore(paris, named: "Paris, France")
        discover.explore(lisbon, named: "Lisbon, Portugal")
        discover.load(.food)
        #expect(discover.rows == [.food: .loaded([tower])])
        await slow.answer("known food", enough)
        #expect(discover.rows == [.food: .loaded(enough)] && slow.asked.count == 2)
    }

    @Test func withoutTokensARowKeepsItsPlaces() async {
        source.known = [makePlace("Tower")]
        source.isPart = true
        source.error = BackendFailure.limited(.monthly)
        let discover = SuggestionsModel(source: source, step: .zero)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.loadEnough([.food])
        await discover.loadAll([.food])
        #expect(discover.searches[.food] == .failed(.limited(.monthly)) && discover.rows[.food] == .loaded(source.known))
        #expect(source.knownCalls.count == 2)
        #expect(discover.refills == 0)
        discover.allowSearches()
        #expect(discover.searches[.food] == nil && discover.refills == 1, "so an open page asks again")
        discover.allowSearches()
        #expect(discover.refills == 1, "but only when something was refused")
        source.error = nil
        source.places = [makePlace("Ramiro")]
        discover.search(.food)
        #expect(await eventually { discover.allPlaces(for: [.food]).count == 2 })
    }

    @Test func aShortWalkKeepsTheRows() async {
        source.known = [makePlace("Tower")]
        let discover = SuggestionsModel(source: source)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        discover.returnHome(to: lisbon, city: "Lisbon, Portugal")
        await discover.loadAll([.food])
        discover.personMoved(to: .init(latitude: 38.72, longitude: -9.14))   // about a kilometer
        #expect(discover.rows[.food] == .loaded(source.known) && !discover.isElsewhere)
        discover.explore(.init(latitude: 48.85, longitude: 2.33), named: "Paris, France")
        discover.returnHome(to: .init(latitude: 38.72, longitude: -9.14), city: "Lisbon, Portugal")
        await discover.loadAll([.food])
        #expect(source.knownCalls == [.food], "home is still where its rows were loaded")
    }

    /// On the metro, for example. What someone is reading mustn't turn gray or jump.
    @Test func afterAShortRideTheRowsStayUntilTheNewPlacesAreHere() async {
        let tower = makePlace("Tower"), bridge = makePlace("Bridge")
        source.known = [tower]
        let discover = SuggestionsModel(source: source, step: .seconds(60))
        discover.explore(lisbon, named: "Lisbon, Portugal")
        discover.returnHome(to: lisbon, city: "Lisbon, Portugal")
        await discover.loadAll([.food, .drinks])
        source.known = [bridge]
        discover.personMoved(to: .init(latitude: 38.74, longitude: -9.14))   // about three kilometers
        #expect(discover.rows == [.food: .loaded([tower]), .drinks: .loaded([tower])] && discover.cityName == "Lisbon")
        discover.load(.food)
        #expect(discover.rows[.food] == .loaded([tower]), "not while it loads either")
        await discover.loadAll([.food])
        #expect(discover.rows == [.food: .loaded([bridge]), .drinks: .loaded([tower])])
        #expect(source.knownCalls.count == 3, "only the row in view was asked for again")
        source.knownError = URLError(.notConnectedToInternet)
        await discover.loadAll([.drinks])
        await discover.loadAll([.drinks])   // too soon
        #expect(discover.rows[.drinks] == .loaded([tower]), "old places are better than none")
        source.knownError = nil
        discover.retry([.food, .drinks, .coffee])   // the page was pulled down
        #expect(await eventually { discover.rows[.drinks] == .loaded([bridge]) })
        #expect(source.knownCalls.count == 5, "only for the row that didn't come")
    }

    @Test func afterAShortRideAPlanGetsThePlacesFromThere() async {
        source.known = ["Tower", "Bridge", "Gate", "Museum"].map { makePlace($0) }
        let discover = SuggestionsModel(source: source)
        discover.personMoved(to: lisbon)
        await discover.loadEnough([.sightseeing])
        source.known = ["Park", "Palace", "Church", "Market"].map { makePlace($0) }
        discover.personMoved(to: .init(latitude: 38.74, longitude: -9.14))
        await discover.loadEnough([.sightseeing])
        #expect(discover.allPlaces(for: [.sightseeing]) == source.known && source.popularCalls.isEmpty)
    }

    /// The row has tried twice, and the first message to the planner does too. The next one still gets the places from here.
    @Test func afterAShortRideAPlanAsksUntilSomethingCame() async {
        let discover = SuggestionsModel(source: slow)
        discover.personMoved(to: lisbon)
        discover.load(.food)
        await slow.answer("known food", enough)
        discover.personMoved(to: .init(latitude: 38.74, longitude: -9.14))
        for _ in 1...2 {
            discover.load(.food, atOnce: true)
            await slow.answer("known food", error: noAnswer)
        }
        var plans = 0
        func plan() { Task { await discover.loadEnough([.food], isForPlan: true); plans += 1 } }
        plan()
        await slow.answer("known food", error: noAnswer)
        #expect(await eventually { plans == 1 } && discover.rows[.food] == .loaded(enough), "better than none")
        plan()
        await slow.answer("known food", [square] + enough)
        #expect(await eventually { plans == 2 } && discover.rows[.food] == .loaded([square] + enough))
        #expect(slow.asked == Array(repeating: "known food", count: 5))
    }

    @Test func afterAShortRideWhatGoogleFoundIsStillThere() async {
        source.known = [makePlace("Tower")]
        source.places = [makePlace("Ramiro", latitude: 38.72), makePlace("Harbor bar", latitude: 38.69)]
        let discover = SuggestionsModel(source: source)
        discover.personMoved(to: lisbon)
        await discover.loadEnough([.food])
        source.known = [makePlace("Bridge")]
        discover.personMoved(to: .init(latitude: 38.74, longitude: -9.14))
        #expect(discover.searches[.food] == .done && discover.allPlaces(for: [.food]).count == 3, "nothing moves yet")
        await discover.loadAll([.food])
        #expect(discover.allPlaces(for: [.food]).map(\.name) == ["Bridge", "Ramiro"], "the harbor is too far now")
        #expect(discover.searches[.food] == nil, "there may be more around here")

        // In a row that hasn't been asked for again yet, a tap brings both.
        discover.personMoved(to: .init(latitude: 38.77, longitude: -9.14))
        source.known = [makePlace("Park")]
        source.places = [makePlace("Kiosk")]
        discover.search(.food)
        #expect(await eventually { discover.allPlaces(for: [.food]).map(\.name) == ["Park", "Kiosk"] })
    }

    /// A page can stay open on a ride, and every new spot would take tokens.
    @Test func afterARideGoogleWaitsForAnotherTap() async {
        source.known = [tower]
        source.places = [makePlace("Ramiro", latitude: 38.72)]
        let discover = SuggestionsModel(source: source)
        discover.personMoved(to: lisbon)
        let tap = discover.visit
        #expect(!discover.hasMovedOn(since: tap))
        await discover.loadEnough([.food])
        #expect(source.popularCalls == [.food] && discover.hasGoogle(.food))

        source.known = [makePlace("Bridge")]
        source.isPart = true
        discover.personMoved(to: .init(latitude: 38.74, longitude: -9.14))
        #expect(discover.hasMovedOn(since: tap) && !discover.hasMovedOn(since: discover.visit), "a page opened here is a new tap")
        await discover.loadEnough([.food], asksGoogle: false)
        await discover.loadEnough([.food], asksGoogle: false)
        #expect(discover.allPlaces(for: [.food]).map(\.name) == ["Bridge", "Ramiro"])
        #expect(discover.hasGoogle(.food) && discover.searches[.food] == nil, "his place is still close, but there may be more here")
        #expect(source.popularCalls == [.food] && source.knownCalls.count == 2, "and nothing hurries for the rest of the known ones")

        discover.personMoved(to: .init(latitude: 38.77, longitude: -9.14))
        await discover.loadEnough([.food], asksGoogle: false)
        #expect(discover.allPlaces(for: [.food]).map(\.name) == ["Bridge"] && !discover.hasGoogle(.food))
        discover.search(.food)
        #expect(await eventually { discover.searches[.food] == .done })
        #expect(source.popularCalls == [.food, .food])
    }

    /// Whoever looks at a kind of place and picks another city has asked for both.
    @Test func pickingACityIsATapToo() {
        let discover = SuggestionsModel(source: source), town = CLLocationCoordinate2D(latitude: 38.74, longitude: -9.14)
        discover.personMoved(to: lisbon)
        let tap = discover.visit
        discover.personMoved(to: town)
        #expect(discover.hasMovedOn(since: tap))
        discover.returnHome(to: town, city: "Lisbon, Portugal")
        #expect(discover.hasMovedOn(since: tap), "they were there already, so that only moved the map")
        discover.explore(paris, named: "Paris, France")
        #expect(!discover.hasMovedOn(since: tap))
        discover.returnHome(to: town, city: "Lisbon, Portugal")
        #expect(!discover.hasMovedOn(since: tap))
        discover.personMoved(to: lisbon)
        #expect(discover.hasMovedOn(since: tap))
    }

    /// The page starts over at the new spot by itself, and only the page knows if someone has tapped since.
    @Test func aRideWhileAPageLoadsLeavesGoogleAlone() async {
        let discover = SuggestionsModel(source: slow)
        discover.personMoved(to: lisbon)
        var isOver = false
        Task { await discover.loadEnough([.food]); isOver = true }
        #expect(await eventually { slow.asked.count == 1 })
        discover.personMoved(to: .init(latitude: 38.74, longitude: -9.14))
        await slow.answer("known food")
        #expect(await eventually { isOver })
        #expect(slow.asked == ["known food"])
    }

    /// On the metro the connection can be gone just then. The page stays open, and someone had asked Google at the last stop.
    @Test func afterAShortRideAnOpenPageGetsThePlacesFromHereOnceItCan() async {
        let discover = SuggestionsModel(source: slow, step: .milliseconds(50)), there = enough + [square]
        discover.personMoved(to: lisbon)
        discover.load(.food)
        await slow.answer("known food", enough)
        discover.search(.food)
        await slow.answer("Google food", [ramiro])
        discover.personMoved(to: .init(latitude: 38.74, longitude: -9.14))
        var isOver = false
        Task { await discover.loadEnough([.food]); await discover.loadRest(.food); isOver = true }
        await slow.answer("known food", error: URLError(.notConnectedToInternet))
        #expect(discover.rows[.food] == .loaded(enough + [ramiro]) && !isOver)
        await slow.answer("known food", there)
        #expect(await eventually { isOver && discover.rows[.food] == .loaded(there + [ramiro]) })
        #expect(slow.asked == ["known food", "Google food", "known food", "known food"])
    }

    /// A tap for more in a row whose places from here didn't come. Those are asked for once more, and come first.
    @Test func afterAShortRideWhatGoogleFindsWaitsForTheKnownPlaces() async {
        let bridge = makePlace("Bridge"), discover = SuggestionsModel(source: slow)
        discover.personMoved(to: lisbon)
        discover.load(.food)
        await slow.answer("known food", [tower])
        discover.personMoved(to: .init(latitude: 38.74, longitude: -9.14))
        discover.load(.food)
        await slow.answer("known food", error: noAnswer)
        discover.search(.food)
        await slow.answer("Google food", [ramiro])
        #expect(discover.rows[.food] == .loaded([tower]) && discover.searches[.food] == .running, "or it would jump twice")
        await slow.answer("known food", [bridge])
        #expect(await eventually { discover.rows[.food] == .loaded([bridge, ramiro]) })
        #expect(discover.searches[.food] == .done)
    }

    /// From a village without bars to the town next to it.
    @Test func afterAShortRideAnEmptyRowIsAskedForAgain() async {
        let town = CLLocationCoordinate2D(latitude: 38.74, longitude: -9.14), tower = makePlace("Tower"), bar = makePlace("Bar")
        let discover = SuggestionsModel(source: source)
        discover.personMoved(to: lisbon)
        await discover.loadAll([.drinks])
        source.known = [tower]
        await discover.loadAll([.food])
        discover.personMoved(to: town)
        #expect(discover.rows == [.food: .loaded([tower]), .drinks: .loaded([])], "nothing moves until there's something new")
        source.known = [bar]
        await discover.loadAll([.drinks])
        #expect(discover.rows[.drinks] == .loaded([bar]))
    }

    /// "Nothing well known nearby" isn't true any more then.
    @Test func afterAShortRideAnEmptyPageStartsOver() async {
        let discover = SuggestionsModel(source: source)
        discover.personMoved(to: lisbon)
        await discover.loadAll([.food, .drinks])
        #expect(discover.rows == [.food: .loaded([]), .drinks: .loaded([])])
        discover.personMoved(to: .init(latitude: 38.74, longitude: -9.14))
        #expect(discover.rows.isEmpty)
    }

    /// On a train every stretch is short, and still it ends in another city.
    @Test func manyShortMovesLeaveTheFirstCitysPlacesBehind() async {
        source.known = [makePlace("Tower")]
        let discover = SuggestionsModel(source: source)
        discover.personMoved(to: lisbon)
        await discover.loadAll([.food])
        let arrival = discover.arrival
        discover.personMoved(to: .init(latitude: 38.76, longitude: -9.14))
        #expect(discover.rows[.food] == .loaded(source.known))
        discover.personMoved(to: .init(latitude: 38.81, longitude: -9.14))
        #expect(discover.rows.isEmpty && discover.arrival == arrival, "eleven kilometers, but the page needn't start over")
        discover.personMoved(to: .init(latitude: 39.10, longitude: -9.14))
        #expect(discover.arrival != arrival)
    }

    @Test func theSamePlaceInTwoRowsCountsOnce() async {
        source.known = [makePlace("Tower"), makePlace("Bar")]
        let discover = SuggestionsModel(source: source)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.loadAll([.food, .drinks])
        #expect(discover.allPlaces(for: [.food, .drinks]).map(\.name) == ["Tower", "Bar"])
    }

    @Test func aPickedCityStaysWhenThePersonMoves() {
        let discover = SuggestionsModel(source: source)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        discover.personMoved(to: .init(latitude: 40.4, longitude: -3.7))
        #expect(discover.cityName == "Lisbon" && discover.isElsewhere)
    }

    @Test func aFailedRowCanBeTriedAgain() async {
        source.knownError = URLError(.timedOut)
        let discover = SuggestionsModel(source: source)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.loadAll([.food])
        #expect(discover.rows[.food] == .failed(.unavailable))
        source.knownError = nil
        source.known = [makePlace("Ramiro")]
        await discover.loadAll([.food])
        #expect(discover.rows[.food] == .loaded(source.known))
    }
}

@MainActor
struct PlannerModelTests {
    let source = FakePlanner()
    let trip = PlannerTrip(city: "Lisbon, Portugal", interests: [.food],
                           places: ["Carmo Convent", "Carmo", "Pastéis de Belém", "Park"].map { makePlace($0) })

    @Test func aReplyArrivesInPiecesAndNamesItsPlaces() async {
        source.words = ["Start at **Carmo", " Convent**, then **Pasteis de Belem**."]
        let planner = PlannerModel(source: source)
        planner.ask("  Plan my day ") { trip }
        #expect(planner.messages.map(\.text) == ["Plan my day"] && planner.isReplying, "the question shows at once")
        #expect(await eventually { !planner.isReplying })
        #expect(planner.messages.map(\.role) == [.user, .assistant])
        #expect(planner.messages.last?.places.map(\.name) == ["Carmo Convent", "Pastéis de Belém"])
        #expect(planner.city == "Lisbon, Portugal")
    }

    /// Its venue is a stop like any other, with a card that opens its guide.
    @Test func aShowInThePlanBringsItsVenue() async {
        source.words = ["Dinner at Carmo, then karaoke at Ego’s."]
        var trip = trip
        trip.events = [LocalEvent(id: "k", title: "Karaoke Night", kind: .karaoke, place: makePlace("Ego’s"), isWeekly: true, weekdays: [4],
                                  date: "2026-12-31", timeZone: .gmt, sourceName: "Ego’s", sourceURL: nil, checkedAt: nil)]
        let planner = PlannerModel(source: source)
        planner.ask("Plan my evening") { trip }
        #expect(await eventually { planner.messages.last?.places.map(\.name) == ["Carmo", "Ego’s"] })
    }

    @Test func placesAreFoundInTheOrderThePlanVisitsThem() {
        let known = ["Pantheon", "Trevi Fountain", "Pantheon Café"].map { makePlace($0) }
        func found(_ text: String) -> [String] { PlannerModel.places(namedIn: text, from: known).map(\.name) }
        #expect(found("The Trevi Fountain, then the Pantheon.") == ["Trevi Fountain", "Pantheon"])
        #expect(found("Coffee at Pantheon Café.") == ["Pantheon Café"], "not the Pantheon itself")
        #expect(found("Stay home.").isEmpty)
    }

    /// Or they'd come without pictures, and there'd be nothing to save as a list.
    @Test func theDemoPlansNameKnownPlaces() {
        func found(_ text: String) -> [String] { PlannerModel.places(namedIn: text, from: DemoData.places).map(\.name) }
        #expect(found(DemoData.plan) == ["Carmo Convent", "Santa Justa Lift", "Time Out Market Lisboa", "Jerónimos Monastery", "Miradouro da Graça"])
        #expect(found(DemoData.planForRain) == ["Calouste Gulbenkian Museum", "Time Out Market Lisboa", "Jerónimos Monastery", "Pavilhão Chinês"])
    }

    @Test func aBrokenReplyIsDroppedAndCanBeAskedAgain() async {
        source.words = ["Start at"]
        source.error = PlannerFailure.unavailable
        let planner = PlannerModel(source: source)
        planner.ask("Plan my day") { trip }
        #expect(await eventually { planner.failure == .unavailable })
        #expect(planner.messages.count == 1 && !planner.isReplying)
        source.error = nil
        planner.retry()
        #expect(await eventually { planner.messages.count == 2 })
        #expect(planner.failure == nil && source.asked.count == 2)
    }

    @Test func stoppingKeepsWhatWasWritten() async {
        source.words = ["Start at Carmo Convent"]
        source.isEndless = true
        let planner = PlannerModel(source: source)
        planner.ask("Plan my day") { trip }
        #expect(await eventually { planner.messages.count == 2 })
        planner.stop()
        #expect(!planner.isReplying && planner.failure == nil)
        #expect(await eventually { planner.messages.last?.places.map(\.name) == ["Carmo Convent"] })
        #expect(planner.messages.last?.text == "Start at Carmo Convent" && planner.failure == nil)
    }

    @Test func aNewPlanStartsClean() async {
        source.words = ["Sure."]
        let planner = PlannerModel(source: source)
        planner.subject = [makePlace("Tower")]
        planner.ask("Plan my day") { trip }
        planner.reset()
        try? await Task.sleep(for: .milliseconds(50))
        #expect(planner.messages.isEmpty && planner.subject.isEmpty && !planner.isReplying)
        planner.ask("Something else") { trip }
        #expect(await eventually { !planner.isReplying })
        #expect(planner.messages.map(\.text) == ["Something else", "Sure."])
    }
}
