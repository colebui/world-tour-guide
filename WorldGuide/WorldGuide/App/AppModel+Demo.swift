import CoreLocation
import Foundation
import MapKit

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
        return AppModel(
            settings: AppSettings(defaults: defaults),
            here: UserLocation(fixed: DemoData.here, city: "Lisbon, Portugal"),
            account: AccountModel(demo: .init(id: "demo", isGuest: true, email: nil, name: nil, usesApple: false),
                                  usedDays: ["2026-12-01", AccountModel.today]),
            subscription: SubscriptionModel(isDemo: true),
            saved: SavedStore(backend: MemoryLists([favorites, trip])),
            recents: recents,
            guides: GuideStore(source: DemoGuides()),
            places: DemoPlaces(),
            directions: DemoDirections(),
            planner: DemoPlanner(),
            now: DemoNow())
    }
}

private struct DemoPlaces: PlacesSource {
    func nearby(types: [String], around center: CLLocationCoordinate2D, radius: Double) async throws -> [Place] {
        DemoData.places.filter { !Set($0.types).isDisjoint(with: types) }
    }

    func popular(for interest: Interest, around center: CLLocationCoordinate2D) async throws -> [Place] {
        DemoData.places.filter { !Set($0.types).isDisjoint(with: interest.placeTypes) }.sorted { $0.score > $1.score }
    }

    func search(_ query: String, near center: CLLocationCoordinate2D?) async throws -> [Place] {
        DemoData.places.filter { $0.name.localizedCaseInsensitiveContains(query) }
    }
}

private struct DemoGuides: GuideSource {
    func stream(for place: Place, locality: String?) -> AsyncThrowingStream<ContentEvent, Error> {
        AsyncThrowingStream { continuation in
            Task {
                try? await Task.sleep(for: DemoMode.serverDelay)
                let guide = DemoData.guide(for: place)
                continuation.yield(.partial(PartialPlaceContent(summary: guide.summary)))
                continuation.yield(.complete(guide))
                continuation.finish()
            }
        }
    }

    func written(for placeIDs: [String]) async throws -> GuidesAhead {
        guard DemoMode.fetchesAhead else { return GuidesAhead() }
        try await Task.sleep(for: DemoMode.serverDelay)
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
        let distance = Measurement(value: meters, unit: UnitLength.meters).formatted(.measurement(width: .abbreviated, usage: .road))
        return TravelOption(mode: mode, polyline: MKPolyline(coordinates: [from, corner, to], count: 3),
                            minutes: max(1, Int(meters / metersPerMinute)), detail: mode == .transit ? "Tram 28" : distance)
    }
}

private struct DemoPlanner: PlannerSource {
    func reply(to turns: [PlannerTurn], about trip: PlannerTrip) -> AsyncThrowingStream<String, Error> {
        AsyncThrowingStream { continuation in
            for word in DemoData.plan.split(separator: " ", omittingEmptySubsequences: false) { continuation.yield(word + " ") }
            continuation.finish()
        }
    }
}

enum DemoData {
    static let here = CLLocationCoordinate2D(latitude: 38.7115, longitude: -9.1405)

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

    static func place(_ name: String, _ latitude: Double, _ longitude: Double, _ types: [String],
                      _ kind: String, _ rating: Double, _ count: Int) -> Place {
        Place(id: "demo-" + name.lowercased().replacingOccurrences(of: " ", with: "-"), name: name,
              coordinate: .init(latitude: latitude, longitude: longitude), types: types,
              address: "Lisbon, Portugal", kind: kind, rating: rating, ratingCount: count)
    }

    static func guide(for place: Place) -> PlaceContent {
        PlaceContent(
            placeId: place.id, tone: nil,
            summary: "\(place.name) is one of the places people remember long after they leave Lisbon.",
            tourGuideIntro: "Stop here for a second and look up. This is a made-up guide for the demo, so none of it is history, but it is the right length and shape. The real app writes one for every place, from Wikipedia and Google's facts, and reads it to you while you walk.",
            notificationBlurb: nil, notifyWorthy: nil, richnessScore: nil, tags: nil,
            history: "In the real app, this part tells you how the place came to be: who built it, what happened here, and why it still stands. It is usually two or three short paragraphs, written to be heard rather than read.\n\nThis second paragraph is here so the page scrolls the way a real one does.",
            funFacts: ["Fun facts are short and surprising, one to a card.",
                       "There are usually three or four of them.",
                       "Swipe sideways to see the rest."],
            stories: [.init(title: "A story worth stopping for", body: "Some places come with a tale. It gets its own title, and the narrator slows down a little to tell it.")],
            details: [.init(heading: "Above the door", body: "Details point at something you can see from where you're standing.")],
            significance: "This says why the place matters to the city and the people who live there.",
            visitingTips: ["Come early, before the tour groups.", "The best light is an hour before sunset.", "Check opening hours before you go."],
            confidence: nil, photoQueries: nil, photos: nil, audioURL: nil, tier: "standard")
    }

    static let plan = """
        **Morning**
        • **9:30** Start at **Carmo Convent**, before it gets busy.
        • **10:30** Walk five minutes to the **Santa Justa Lift** for the view.

        **Midday**
        • **12:30** Lunch at **Time Out Market Lisboa**. Go for a stall you've never heard of.

        **Afternoon**
        • **14:30** Tram to **Jerónimos Monastery**, then a custard tart at **Pastéis de Belém** next door.
        • **18:30** Finish at **Miradouro da Graça** for the sunset.

        Want it slower, or with a museum in the middle?
        """
}
