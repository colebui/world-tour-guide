import CoreLocation
import Foundation
import MapKit
import UIKit

/// Demo mode (`-demo`): the whole app on made-up data. No sign-in, no network calls of ours, no API
/// keys. The UI tests run on it. Places are real, so Apple's maps and pictures work; ratings, guides
/// and lists are invented.
extension AppModel {
    static func demo() -> AppModel {
        let defaults = UserDefaults(suiteName: "demo")!
        defaults.removePersistentDomain(forName: "demo")
        let trip = PlaceList(name: "Lisbon weekend", items: [DemoData.belem, DemoData.timeOut, DemoData.gulbenkian].map(SavedItem.init))
        let favorites = PlaceList(id: PlaceList.favoritesID, name: "Favorites", items: [DemoData.jeronimos, DemoData.miradouro].map(SavedItem.init))
        let recents = RecentsStore(file: nil)
        for place in [DemoData.carmo, DemoData.santaJusta, DemoData.jeronimos] { recents.add(place) }
        let account = AccountModel(demo: .init(id: "demo", isGuest: true, email: nil, name: nil, usesApple: false),
                                   usedDays: DemoMode.hasUsedDays ? (1...5).map { "2026-12-0\($0)" } : ["2026-12-01", AccountModel.today],
                                   plan: DemoMode.hasPlus ? .plus : .free)
        let purse = DemoPurse(of: account)
        let app = AppModel(
            settings: AppSettings(defaults: defaults),
            here: UserLocation(fixed: DemoData.here, city: "Lisbon, Portugal"),
            account: account,
            shop: purse,
            tokens: purse,
            saved: SavedStore(backend: MemoryLists([favorites, trip])),
            recents: recents,
            guides: GuideStore(source: DemoGuides()),
            places: DemoPlaces(),
            directions: DemoDirections(),
            planner: DemoPlanner(),
            now: DemoNow(account: account))
        // For a UI test that reads which steps were noted. They only go into that file.
        if let path = ProcessInfo.processInfo.environment["JOURNEY_FILE"] {
            Journey.current = JourneyLog(of: app, file: URL(filePath: path), post: { _ in throw URLError(.notConnectedToInternet) })
        }
        if DemoMode.isOnARide {
            let returns = NotificationCenter.default.notifications(named: UIApplication.willEnterForegroundNotification)
            Task {
                var spot = DemoData.here
                for await _ in returns.map({ _ in }) {
                    spot.latitude += 0.027
                    app.discover.personMoved(to: spot)
                }
            }
        }
        return app
    }
}

/// The tokens someone has, and a shop where everything is free. What they buy there is theirs a second later.
private final class DemoPurse: TokenSource, ShopSource {
    private static let plans = ["worldguide.plus.monthly": 400, "worldguide.pro.monthly": 800]
    private static let packs = ["worldguide.tokens.200": 200, "worldguide.tokens.500": 500, "worldguide.tokens.1200": 1_200]
    private static let prices = ["worldguide.plus.monthly": "$4.99", "worldguide.pro.monthly": "$9.99",
                                 "worldguide.tokens.200": "$2.99", "worldguide.tokens.500": "$6.99", "worldguide.tokens.1200": "$14.99"]
    private let account: AccountModel
    /// Everyone gets 250 for a start.
    private var extra = 250
    private var onPlan: ((Plan) -> Void)?

    init(of account: AccountModel) { self.account = account }

    func balance() async throws -> TokenBalance {
        let uses: [TokenKind: Int] = DemoMode.hasNoTokens ? [.guide: 136, .famousGuide: 76, .venue: 48, .plan: 22, .map: 18]
                                                          : [.guide: 85, .famousGuide: 38, .venue: 24, .plan: 14]
        let used = uses.values.reduce(0, +), limit = Self.plans.first { Plan(product: $0.key) == account.plan }?.value ?? 50
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        return TokenBalance(used: min(used, limit), limit: limit, resetsAt: calendar.dateInterval(of: .month, for: .now)!.end,
                            extra: extra - max(0, used - limit), uses: uses,
                            prices: [.guide: 17, .famousGuide: 38, .venue: 12, .plan: 1, .map: 4], plans: Self.plans, packs: Self.packs)
    }

    var isOpen: Bool { DemoMode.hasShop }

    func follow(_ onPlan: @escaping (Plan) -> Void) {
        self.onPlan = onPlan
        onPlan(account.plan)
    }

    func offers(_ products: [String]) async -> [Offer] {
        products.compactMap { id in Self.prices[id].map { Offer(id: id, price: $0, period: Self.plans[id] == nil ? nil : .month) } }
    }

    func buy(_ product: String) async throws -> Bool {
        try await Task.sleep(for: .seconds(1))
        if let tokens = Self.packs[product] {
            extra += tokens
        } else {
            onPlan?(Plan(product: product))
            account.update(plan: Plan(product: product))
        }
        return true
    }

    func restore() async throws {}
}

private struct DemoPlaces: PlacesSource {
    private let places = DemoData.places + DemoData.rome

    /// The ones most people have been to, so there's something left for Google to find.
    func known(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double, most: Int) async throws -> KnownPlaces {
        let famous = all(for: interest, around: center, radius: 30_000).filter { $0.ratingCount! > 15_000 }.prefix(most)
        return KnownPlaces(places: famous.map { Place(id: $0.id, name: $0.name, coordinate: $0.coordinate, types: $0.types, kind: $0.kind) })
    }

    func pins(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double) async throws -> [Place] {
        guard !DemoMode.hasNoTokens else { throw BackendFailure.limited(.monthly) }
        return all(for: interest, around: center, radius: radius)
    }

    func popular(for interest: Interest, around center: CLLocationCoordinate2D) async throws -> [Place] {
        guard !DemoMode.hasNoTokens else { throw BackendFailure.limited(.monthly) }
        return all(for: interest, around: center, radius: 30_000)
    }

    /// Best first.
    private func all(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double) -> [Place] {
        let types = (interest.map { [$0] } ?? [.sightseeing, .museums, .outdoors]).flatMap(DemoData.types)
        return places.filter { !Set($0.types).isDisjoint(with: types) && center.distance(to: $0.coordinate) < radius }
            .sorted { $0.score > $1.score }
    }

    func search(_ query: String, near center: CLLocationCoordinate2D?) async throws -> [Place] {
        places.filter { $0.name.localizedCaseInsensitiveContains(query) }
    }
}

private struct DemoGuides: GuideSource {
    func stream(for place: Place, locality: String?) -> AsyncThrowingStream<ContentEvent, Error> {
        AsyncThrowingStream { continuation in
            Task {
                try? await Task.sleep(for: DemoMode.serverDelay, tolerance: .zero)
                guard !DemoMode.hasNoTokens else { return continuation.finish(throwing: ContentService.ContentError.limited(.monthly)) }
                let guide = DemoData.guide(for: place)
                continuation.yield(.partial(PartialPlaceContent(summary: guide.summary)))
                continuation.yield(.complete(guide))
                continuation.finish()
            }
        }
    }

    func written(for placeIDs: [String]) async throws -> GuidesAhead {
        guard DemoMode.fetchesAhead, !DemoMode.hasNoTokens else { return GuidesAhead() }
        try await Task.sleep(for: DemoMode.serverDelay, tolerance: .zero)
        return GuidesAhead(guides: DemoData.places.filter { placeIDs.contains($0.id) }.map(DemoData.guide),
                           includedUntil: .distantFuture)
    }
}

private struct DemoDirections: DirectionsSource {
    func route(from: CLLocationCoordinate2D, to: CLLocationCoordinate2D, mode: TransportMode) async throws -> TravelOption {
        let corner = CLLocationCoordinate2D(latitude: from.latitude, longitude: to.longitude)
        let meters = from.distance(to: corner) + corner.distance(to: to)
        let metersPerMinute: Double = switch mode {
        case .walk: 80
        case .transit: 220
        case .drive: 400
        }
        return TravelOption(mode: mode, polyline: MKPolyline(coordinates: [from, corner, to], count: 3),
                            minutes: max(1, Int(meters / metersPerMinute)), detail: mode == .transit ? "Tram 28" : DistanceText.short(meters))
    }
}

private struct DemoPlanner: PlannerSource {
    func reply(to turns: [PlannerTurn], about trip: PlannerTrip) -> AsyncThrowingStream<String, Error> {
        AsyncThrowingStream { continuation in
            guard !DemoMode.hasNoTokens else { return continuation.finish(throwing: PlannerFailure.limited(.monthly)) }
            let plan = turns.last?.text.contains("rain") == true ? DemoData.planForRain : DemoData.plan
            for word in plan.split(separator: " ", omittingEmptySubsequences: false) { continuation.yield(word + " ") }
            continuation.finish()
        }
    }
}

enum DemoData {
    /// Far enough from every pin, or the blue dot covers a name.
    static let here = CLLocationCoordinate2D(latitude: 38.7110, longitude: -9.1398)

    static let carmo = place("Carmo Convent", 38.7120, -9.1406, ["historical_landmark"], "Historical landmark", 4.6, 21_400)
    static let santaJusta = place("Santa Justa Lift", 38.7121, -9.1394, ["tourist_attraction"], "Tourist attraction", 4.2, 48_900)
    static let belem = place("Belém Tower", 38.6916, -9.2160, ["historical_landmark"], "Historical landmark", 4.5, 97_300)
    static let jeronimos = place("Jerónimos Monastery", 38.6979, -9.2068, ["historical_landmark"], "Historical landmark", 4.6, 71_800)
    static let miradouro = place("Miradouro da Graça", 38.7163, -9.1315, ["observation_deck", "tourist_attraction"], "Observation deck", 4.7, 15_200)
    static let timeOut = place("Time Out Market Lisboa", 38.7069, -9.1459, ["market", "restaurant"], "Food hall", 4.4, 82_600)
    static let gulbenkian = place("Calouste Gulbenkian Museum", 38.7376, -9.1546, ["museum"], "Art museum", 4.7, 23_700)

    static let places: [Place] = [
        carmo, santaJusta, belem, jeronimos, miradouro, timeOut, gulbenkian,
        place("Praça do Comércio", 38.7075, -9.1364, ["tourist_attraction", "historical_landmark"], "Plaza", 4.7, 104_000),
        place("São Jorge Castle", 38.7139, -9.1335, ["castle", "historical_landmark"], "Castle", 4.4, 77_500),
        place("Lisbon Cathedral", 38.7099, -9.1331, ["church", "historical_landmark"], "Cathedral", 4.4, 33_900),
        place("National Tile Museum", 38.7247, -9.1138, ["museum"], "Museum", 4.6, 19_800),
        place("MAAT", 38.6957, -9.1941, ["museum", "art_gallery"], "Modern art museum", 4.2, 14_100),
        place("Jardim da Estrela", 38.7146, -9.1601, ["park", "garden"], "Garden", 4.6, 21_000),
        place("Parque Eduardo VII", 38.7285, -9.1526, ["park"], "Park", 4.5, 39_000),
        place("Pastéis de Belém", 38.6975, -9.2032, ["bakery", "cafe"], "Pastry shop", 4.6, 98_700),
        place("Café A Brasileira", 38.7107, -9.1420, ["cafe"], "Coffee shop", 4.0, 26_300),
        place("Cervejaria Ramiro", 38.7207, -9.1358, ["restaurant"], "Seafood restaurant", 4.4, 24_400),
        place("Pavilhão Chinês", 38.7151, -9.1465, ["bar", "cocktail_bar"], "Cocktail bar", 4.5, 5_900),
        place("Park Rooftop", 38.7109, -9.1470, ["bar"], "Rooftop bar", 4.3, 9_800),
    ]

    /// For looking at another city.
    static let rome: [Place] = [
        place("Colosseum", 41.8902, 12.4922, ["tourist_attraction", "historical_landmark"], "Historical landmark", 4.8, 412_000, in: "Rome, Italy"),
        place("Trevi Fountain", 41.9009, 12.4833, ["tourist_attraction"], "Fountain", 4.7, 389_000, in: "Rome, Italy"),
        place("Pantheon", 41.8986, 12.4769, ["historical_landmark", "church"], "Historical landmark", 4.8, 241_000, in: "Rome, Italy"),
        place("Roman Forum", 41.8925, 12.4853, ["historical_landmark"], "Archaeological site", 4.7, 158_000, in: "Rome, Italy"),
        place("Castel Sant'Angelo", 41.9031, 12.4663, ["castle", "museum"], "Castle", 4.7, 133_000, in: "Rome, Italy"),
        place("Vatican Museums", 41.9065, 12.4536, ["museum"], "Museum", 4.6, 186_000, in: "Rome, Italy"),
        place("Villa Borghese", 41.9129, 12.4852, ["park", "garden"], "Park", 4.6, 87_400, in: "Rome, Italy"),
        place("Orange Garden", 41.8849, 12.4801, ["park", "garden"], "Garden", 4.7, 29_100, in: "Rome, Italy"),
        place("Campo de' Fiori", 41.8956, 12.4722, ["market", "tourist_attraction"], "Market", 4.4, 98_200, in: "Rome, Italy"),
        place("Roscioli", 41.8940, 12.4739, ["restaurant"], "Italian restaurant", 4.4, 8_900, in: "Rome, Italy"),
        place("Armando al Pantheon", 41.8990, 12.4764, ["restaurant"], "Roman restaurant", 4.5, 4_100, in: "Rome, Italy"),
        place("Sant'Eustachio Il Caffè", 41.8983, 12.4755, ["cafe", "coffee_shop"], "Coffee shop", 4.3, 19_600, in: "Rome, Italy"),
        place("Salotto 42", 41.8998, 12.4797, ["bar", "cocktail_bar"], "Cocktail bar", 4.2, 3_300, in: "Rome, Italy"),
    ]

    static func types(for interest: Interest) -> [String] {
        switch interest {
        case .sightseeing: ["tourist_attraction", "historical_landmark"]
        case .food: ["restaurant"]
        case .drinks: ["bar"]
        case .coffee: ["cafe", "bakery"]
        case .outdoors: ["park"]
        case .museums: ["museum"]
        case .shopping: ["market"]
        case .activities, .nightlife: []
        }
    }

    static func place(_ name: String, _ latitude: Double, _ longitude: Double, _ types: [String],
                      _ kind: String, _ rating: Double, _ count: Int, in city: String = "Lisbon, Portugal") -> Place {
        Place(id: "demo-" + name.lowercased().replacingOccurrences(of: " ", with: "-"), name: name,
              coordinate: .init(latitude: latitude, longitude: longitude), types: types,
              address: city, kind: kind, rating: rating, ratingCount: count)
    }

    static func guide(for place: Place) -> PlaceContent {
        PlaceContent(
            placeId: place.id, tone: nil,
            summary: "\(place.name) is one of the places people remember long after the trip is over.",
            tourGuideIntro: "Stop here for a second and look up. This is a made-up guide for the demo, so none of it is history, but it is the right length and shape. The real app writes one for every place, from Wikipedia and Google’s facts, and reads it to you while you walk.",
            notificationBlurb: nil, notifyWorthy: nil, richnessScore: nil, tags: nil,
            history: "In the real app, this part tells you how the place came to be: who built it, what happened here, and why it still stands. It is usually two or three short paragraphs, written to be heard rather than read.\n\nThis second paragraph is here so the page scrolls the way a real one does.",
            funFacts: ["Fun facts are short and surprising, one to a card.",
                       "There are usually three or four of them.",
                       "Swipe sideways to see the rest."],
            stories: [.init(title: "A story worth stopping for", body: "Some places come with a tale. It gets its own title, and the narrator slows down a little to tell it.")],
            popCulture: ["This part is for movies, shows, games, songs, memes and TikTok trends.",
                         "It only shows up when something like that really happened here."],
            popCultureSources: ["https://en.wikipedia.org/wiki/Popular_culture", nil],
            details: [.init(heading: "Above the door", body: "Details point at something you can see from where you’re standing.")],
            significance: "This says why the place matters to the city and the people who live there.",
            visitingTips: ["Come early, before the tour groups.", "The best light is an hour before sunset.", "Check opening hours before you go."],
            confidence: nil, photoQueries: nil, photos: nil, audioURL: nil, tier: "standard")
    }

    static let plan = """
        **Morning**
        • **9:30 AM** **Carmo Convent**, before the crowds.
        • **10:30 AM** Up the **Santa Justa Lift**.

        **Midday**
        • **12:30 PM** Lunch at **Time Out Market Lisboa**.

        **Afternoon**
        • **2:30 PM** Tram to **Jerónimos Monastery**, then a custard tart from the bakery next door.
        • **6:30 PM** Sunset at **Miradouro da Graça**.

        Want it slower, or with a museum?
        """

    static let planForRain = """
        Then stay under a roof.

        **Morning**
        • **10 AM** **Calouste Gulbenkian Museum**. Two hours go by fast.

        **Midday**
        • **12:30 PM** Long lunch at **Time Out Market Lisboa**.

        **Afternoon**
        • **2:30 PM** Tram to **Jerónimos Monastery** and its vaulted cloister.
        • **6 PM** Drinks at **Pavilhão Chinês**.
        """
}
