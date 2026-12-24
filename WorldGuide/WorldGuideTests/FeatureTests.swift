import CoreLocation
import Foundation
import MapKit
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
        store.retry(makePlace("Tower"))
        #expect(await eventually { guide.phase == .ready })
    }
}

@MainActor
struct MapModelTests {
    let source = FakePlaces()

    private func region(_ latitude: Double, _ longitude: Double, span: Double = 0.02) -> MKCoordinateRegion {
        .init(center: .init(latitude: latitude, longitude: longitude), span: .init(latitudeDelta: span, longitudeDelta: span))
    }

    @Test func movingALittleDoesNotAskAgain() async {
        source.places = [makePlace("Tower")]
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { !map.places.isEmpty })
        map.cameraSettled(on: region(38.711, -9.141))
        try? await Task.sleep(for: .milliseconds(500))
        #expect(source.nearbyCalls == 1)
    }

    @Test func zoomedOutPastACityNothingIsAsked() async {
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14, span: 20))
        try? await Task.sleep(for: .milliseconds(500))
        #expect(source.nearbyCalls == 0)
    }

    @Test func aListStaysOnTheMapUntilClosed() async {
        source.places = [makePlace("Tower")]
        let map = MapModel(source: source)
        map.show([makePlace("Museum")], named: "Trip")
        map.cameraSettled(on: region(38.71, -9.14))
        try? await Task.sleep(for: .milliseconds(500))
        #expect(map.places.map(\.name) == ["Museum"] && source.nearbyCalls == 0)
        map.closeList()
        #expect(await eventually { map.places.map(\.name) == ["Tower"] })
    }

    @Test func aFailureIsShownAndClears() async {
        source.error = URLError(.timedOut)
        let map = MapModel(source: source)
        map.cameraSettled(on: region(38.71, -9.14))
        #expect(await eventually { map.failedToLoad })
        source.error = nil
        source.places = [makePlace("Tower")]
        map.reload()
        #expect(await eventually { !map.failedToLoad && !map.places.isEmpty })
    }
}

@MainActor
struct SuggestionsModelTests {
    let source = FakePlaces()
    let lisbon = CLLocationCoordinate2D(latitude: 38.71, longitude: -9.14)

    @Test func eachRowLoadsOnceAndComesBackInstantly() async {
        source.places = [makePlace("Tower")]
        let discover = SuggestionsModel(source: source)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.load([.food, .drinks])
        await discover.load([.food, .drinks])
        #expect(Set(source.popularCalls) == [.food, .drinks] && source.popularCalls.count == 2)
        #expect(discover.cityName == "Lisbon")
        discover.explore(.init(latitude: 48.85, longitude: 2.33), named: "Paris, France")
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.load([.food])
        #expect(source.popularCalls.count == 2, "the city's rows were kept")
    }

    @Test func aPickedCityStaysWhenThePersonMoves() {
        let discover = SuggestionsModel(source: source)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        discover.personMoved(to: .init(latitude: 40.4, longitude: -3.7))
        #expect(discover.cityName == "Lisbon" && discover.isElsewhere)
    }

    @Test func aFailedRowCanBeTriedAgain() async {
        source.error = URLError(.timedOut)
        let discover = SuggestionsModel(source: source)
        discover.explore(lisbon, named: "Lisbon, Portugal")
        await discover.load([.food])
        #expect(discover.rows[.food] == .failed)
        source.error = nil
        source.places = [makePlace("Ramiro")]
        await discover.retry(.food)
        #expect(discover.rows[.food] == .loaded(source.places))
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
        planner.ask("  Plan my day ", about: trip)
        #expect(await eventually { !planner.isReplying })
        #expect(planner.messages.map(\.role) == [.user, .assistant])
        #expect(planner.messages.first?.text == "Plan my day")
        #expect(planner.messages.last?.places.map(\.name) == ["Carmo Convent", "Pastéis de Belém"])
    }

    @Test func aBrokenReplyIsDroppedAndCanBeAskedAgain() async {
        source.words = ["Start at"]
        source.error = PlannerFailure.unavailable
        let planner = PlannerModel(source: source)
        planner.ask("Plan my day", about: trip)
        #expect(await eventually { planner.failure == .unavailable })
        #expect(planner.messages.count == 1 && !planner.isReplying)
        source.error = nil
        planner.retry()
        #expect(await eventually { planner.messages.count == 2 })
        #expect(planner.failure == nil && source.asked.count == 2)
    }

    @Test func aNewPlanStartsClean() async {
        source.words = ["Sure."]
        let planner = PlannerModel(source: source)
        planner.ask("Plan my day", about: trip)
        planner.reset()
        try? await Task.sleep(for: .milliseconds(50))
        #expect(planner.messages.isEmpty && !planner.isReplying)
    }
}
