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
    /// The well-known ones.
    var known: [Place] = []
    /// Some of them didn't come.
    var isPart = false
    /// Like our server, which only knows what's in the circle it's asked about.
    var leavesOutWhatIsFar = false
    var knownError: Error?
    /// What Google finds.
    var places: [Place] = []
    var error: Error?
    /// What each question was about. Nil is any kind, or sights.
    private(set) var knownCalls: [Interest?] = []
    private(set) var pinCalls: [Interest?] = []
    private(set) var popularCalls: [Interest] = []

    func known(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double, most: Int) async throws -> KnownPlaces {
        knownCalls.append(interest)
        if let knownError { throw knownError }
        return KnownPlaces(places: known.filter { !leavesOutWhatIsFar || center.distance(to: $0.coordinate) < radius }, isPart: isPart)
    }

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

/// Leaves every question open until the test answers it, in whatever order.
@MainActor
final class SlowPlaces: PlacesSource {
    /// Such as "known food" or "Google food".
    private(set) var asked: [String] = []
    private var open: [(question: String, answer: CheckedContinuation<KnownPlaces, Error>)] = []

    private func ask(_ whom: String, _ interest: Interest?) async throws -> KnownPlaces {
        let question = "\(whom) \(interest?.rawValue ?? "sights")"
        asked.append(question)
        return try await withCheckedThrowingContinuation { open.append((question, $0)) }
    }

    /// Answers this question, the older one if it's open twice, and gives the app a moment with the answer.
    func answer(_ question: String, _ places: [Place] = [], isPart: Bool = false, error: Error? = nil) async {
        #expect(await eventually { open.contains { $0.question == question } }, "\(question) isn't open. Asked so far: \(asked)")
        guard let number = open.firstIndex(where: { $0.question == question }) else { return }
        let answer = open.remove(at: number).answer
        if let error { answer.resume(throwing: error) } else { answer.resume(returning: KnownPlaces(places: places, isPart: isPart)) }
        await settle()
    }

    /// Long enough for the app to ask what it wants to know next.
    func settle() async { try? await Task.sleep(for: .milliseconds(50)) }

    func known(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double, most: Int) async throws -> KnownPlaces {
        try await ask("known", interest)
    }

    func pins(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double) async throws -> [Place] {
        try await ask("Google", interest).places
    }

    func popular(for interest: Interest, around center: CLLocationCoordinate2D) async throws -> [Place] {
        try await ask("Google", interest).places
    }

    func search(_ query: String, near center: CLLocationCoordinate2D?) async throws -> [Place] { [] }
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
    var answer = TokenBalance.with(used: 30, of: 400)
    /// What comes before that, one each time.
    var first: [TokenBalance] = []
    var error: Error?
    private(set) var asked = 0

    func balance() async throws -> TokenBalance {
        asked += 1
        if let error { throw error }
        return first.isEmpty ? answer : first.removeFirst()
    }
}

extension TokenBalance {
    static func with(used: Int, of limit: Int, extra: Int = 0, uses: [TokenKind: Int] = [:], resetsAt: Date = .distantFuture) -> TokenBalance {
        TokenBalance(used: used, limit: limit, resetsAt: resetsAt, extra: extra, uses: uses, prices: [.guide: 17],
                     plans: [plus: 400, pro: 800], packs: [pack: 500])
    }

    static let plus = "worldguide.plus.monthly", pro = "worldguide.pro.monthly", pack = "worldguide.tokens.500"
}

/// Sells everything for the same price, or whatever `answer` says.
@MainActor
final class FakeShop: ShopSource {
    var isOpen = true
    var hasOffers = true
    var answer: Result<Bool, Error> = .success(true)
    private(set) var bought: [String] = []
    private(set) var asked: [[String]] = []
    /// What the App Store says that someone has.
    private(set) var tellPlan: (Plan) -> Void = { _ in }

    func follow(_ onPlan: @escaping (Plan) -> Void) { tellPlan = onPlan }

    func offers(_ products: [String]) async -> [Offer] {
        asked.append(products)
        return hasOffers ? products.map { Offer(id: $0, price: "$4.99", period: nil) } : []
    }

    func buy(_ product: String) async throws -> Bool {
        let isBought = try answer.get()
        if isBought { bought.append(product) }
        return isBought
    }

    func restore() async throws { _ = try answer.get() }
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
    let places = FakePlaces(), guides = FakeGuides(), planner = FakePlanner(), lists = LoggedLists(), now = FakeNow()
    let shop = FakeShop(), tokens = FakeTokens()
    let app: AppModel

    init(usedDays: [String] = [], here: CLLocationCoordinate2D = .init(latitude: 38.71, longitude: -9.14)) {
        app = AppModel(
            settings: AppSettings(defaults: UserDefaults(suiteName: "test-\(UUID().uuidString)")!),
            here: UserLocation(fixed: here, city: "Lisbon, Portugal"),
            account: AccountModel(demo: .init(id: "test", isGuest: true, email: nil, name: nil, usesApple: false), usedDays: usedDays),
            shop: shop,
            tokens: tokens,
            saved: SavedStore(backend: lists),
            recents: RecentsStore(file: nil),
            guides: GuideStore(source: guides),
            places: places,
            directions: FakeDirections(),
            planner: planner,
            now: now)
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
