import CoreLocation
import Foundation
import MapKit
import Testing
@testable import WorldGuide

/// A place in Lisbon unless told otherwise.
func makePlace(_ name: String, id: String? = nil, latitude: Double = 38.71, longitude: Double = -9.14,
               types: [String] = ["museum"], rating: Double? = nil, count: Int? = nil) -> Place {
    Place(id: id ?? name.lowercased(), name: name, coordinate: .init(latitude: latitude, longitude: longitude),
          types: types, rating: rating, ratingCount: count)
}

/// Answers from a list and remembers what it was asked.
@MainActor
final class FakePlaces: PlacesSource {
    var places: [Place] = []
    var error: Error?
    /// What each search for pins was for. Nil is sights.
    private(set) var pinCalls: [Interest?] = []
    private(set) var popularCalls: [Interest] = []

    func pins(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double) async throws -> [Place] {
        pinCalls.append(interest)
        if let error { throw error }
        return places
    }

    func popular(for interest: Interest, around center: CLLocationCoordinate2D) async throws -> [Place] {
        popularCalls.append(interest)
        if let error { throw error }
        return places
    }

    func search(_ query: String, near center: CLLocationCoordinate2D?) async throws -> [Place] { places }
}

/// Plays back the same events for every place, and then the error if there is one.
@MainActor
final class FakeGuides: GuideSource {
    var events: [ContentEvent] = []
    var ahead = GuidesAhead()
    var error: Error?
    /// Fails only the next time, before any event.
    var nextError: Error?
    /// Leaves the answer open after the last event, for a test that sends the `rest` itself.
    var staysOpen = false
    private(set) var rest: AsyncThrowingStream<ContentEvent, Error>.Continuation?
    private(set) var calls = 0
    private(set) var askedAhead: [[String]] = []

    func stream(for place: Place, locality: String?) -> AsyncThrowingStream<ContentEvent, Error> {
        calls += 1
        let events = nextError == nil ? events : [], error = nextError ?? error
        nextError = nil
        let (stream, rest) = AsyncThrowingStream<ContentEvent, Error>.makeStream()
        for event in events { rest.yield(event) }
        if staysOpen { self.rest = rest } else { rest.finish(throwing: error) }
        return stream
    }

    func written(for placeIDs: [String]) async throws -> GuidesAhead {
        askedAhead.append(placeIDs)
        if let error { throw error }
        return ahead
    }

    static func content(for placeID: String = "x", audio: String? = nil, photos: [String] = []) -> PlaceContent {
        PlaceContent(placeId: placeID, tone: nil, summary: "Short.", tourGuideIntro: "Welcome in.",
                     notificationBlurb: nil, notifyWorthy: nil, richnessScore: nil, tags: nil, history: "Old.",
                     funFacts: ["One.", "Two."], stories: [.init(title: "The ghost", body: "Boo.")],
                     popCulture: ["A movie.", "A meme."], details: nil,
                     significance: nil, visitingTips: ["Go early."], confidence: nil, photoQueries: nil,
                     photos: photos.map { .init(url: $0, source: nil, attribution: nil, license: nil) },
                     audioURL: audio, tier: nil)
    }
}

/// Says the given words, or fails.
@MainActor
final class FakePlanner: PlannerSource {
    var words: [String] = []
    var error: Error?
    /// Keeps the reply open after the last word, as if more were coming.
    var isEndless = false
    private(set) var asked: [[PlannerTurn]] = []
    private(set) var trips: [PlannerTrip] = []

    func reply(to turns: [PlannerTurn], about trip: PlannerTrip) -> AsyncThrowingStream<String, Error> {
        asked.append(turns)
        trips.append(trip)
        let words = words, error = error, isEndless = isEndless
        return AsyncThrowingStream { continuation in
            for word in words { continuation.yield(word) }
            if !isEndless { continuation.finish(throwing: error) }
        }
    }
}

/// Answers with a balance, or fails.
@MainActor
final class FakeTokens: TokenSource {
    var answer = TokenBalance(used: 300, limit: 2_000, uses: [.guide: 300], prices: [.guide: 17])
    var error: Error?

    func balance() async throws -> TokenBalance {
        if let error { throw error }
        return answer
    }
}

/// Every route is one straight line that takes ten minutes.
@MainActor
struct FakeDirections: DirectionsSource {
    func route(from: CLLocationCoordinate2D, to: CLLocationCoordinate2D, mode: TransportMode) async throws -> TravelOption {
        .straight(from, to, by: mode)
    }
}

extension TravelOption {
    static func straight(_ from: CLLocationCoordinate2D, _ to: CLLocationCoordinate2D, by mode: TransportMode) -> TravelOption {
        TravelOption(mode: mode, polyline: MKPolyline(coordinates: [from, to], count: 2), minutes: 10, detail: "0.5 mi")
    }
}

/// Keeps nothing, and writes down what it was told to do.
@MainActor
final class LoggedLists: ListsBackend {
    private(set) var log: [String] = []
    func observe(_ onChange: @escaping ([PlaceList]) -> Void) { onChange([]) }
    func save(_ list: PlaceList, order: Int) { log.append("save \(list.name)") }
    func add(_ item: SavedItem, to list: PlaceList, order: Int) { log.append("add \(item.name) to \(list.name)") }
    func remove(_ item: SavedItem, from list: PlaceList) { log.append("remove \(item.name) from \(list.name)") }
    func rename(_ list: PlaceList) { log.append("rename to \(list.name)") }
    func saveOrder(_ ids: [UUID]) { log.append("order \(ids.count)") }
    func delete(_ id: UUID) { log.append("delete") }
}

/// The whole app on fakes, standing in Lisbon with some free days used.
@MainActor
struct TestApp {
    let places = FakePlaces(), guides = FakeGuides(), planner = FakePlanner(), tokens = FakeTokens(), lists = LoggedLists()
    let app: AppModel

    init(usedDays: [String] = [], here: CLLocationCoordinate2D = .init(latitude: 38.71, longitude: -9.14)) {
        app = AppModel(
            settings: AppSettings(defaults: UserDefaults(suiteName: "test-\(UUID().uuidString)")!),
            here: UserLocation(fixed: here, city: "Lisbon, Portugal"),
            account: AccountModel(demo: .init(id: "test", isGuest: true, email: nil, name: nil, usesApple: false), usedDays: usedDays),
            subscription: SubscriptionModel(isDemo: true),
            tokens: tokens,
            saved: SavedStore(backend: lists),
            recents: RecentsStore(file: nil),
            guides: GuideStore(source: guides),
            places: places,
            directions: FakeDirections(),
            planner: planner,
            now: FakeNow())
        app.discover.explore(here, named: "Lisbon, Portugal")
    }
}

/// Waits until something becomes true, for work that finishes on its own time. It's patient, because GitHub's Macs can
/// stand still for half a minute.
@MainActor
func eventually(_ condition: () -> Bool) async -> Bool {
    for _ in 0..<3_000 {
        if condition() { return true }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return condition()
}

/// The tests in here take turns. The iPhone has one audio session, and a player that stops turns it off for every other
/// player too. The app has only one.
@Suite(.serialized)
enum OneAtATime {}
