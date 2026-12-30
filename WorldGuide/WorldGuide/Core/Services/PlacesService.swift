import CoreLocation
import Foundation

/// Where places come from. The app uses our backend; demo mode and tests use made-up places.
/// Only the well-known ones cost nothing, so the app asks for the others when someone taps for them, and never by itself.
protocol PlacesSource {
    /// The well-known places of one kind, or of every kind, best known first. They have no ratings.
    func known(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double, most: Int) async throws -> KnownPlaces
    /// Google's pins for the map: up to 20 places of one kind, or sights.
    func pins(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double) async throws -> [Place]
    /// Google's best places for one interest, best first, with ratings.
    func popular(for interest: Interest, around center: CLLocationCoordinate2D) async throws -> [Place]
    /// Cities or places matching what someone typed, the ones near `center` first.
    func search(_ query: String, near center: CLLocationCoordinate2D?) async throws -> [Place]
}

/// An answer about well-known places.
nonisolated struct KnownPlaces: Sendable {
    let places: [Place]
    /// Wikipedia or Google didn't answer in time about some, so asking again can bring more.
    var isPart = false
}

/// Where only some places came, this keeps the map and Discover from asking for the rest all the time. Each question makes
/// the backend ask Wikipedia and Google for all that's missing. So the next one waits five seconds after the first answer,
/// ten after the second, and so on.
nonisolated struct RetryPause: Sendable {
    static let step = Duration.seconds(5)
    private(set) var answers = 0
    /// Nil while a question is on its way.
    private var lastAnswer: ContinuousClock.Instant?

    mutating func begin() { lastAnswer = nil }

    mutating func end() {
        answers += 1
        lastAnswer = .now
    }

    func isOver(_ step: Duration, at time: ContinuousClock.Instant = .now) -> Bool {
        lastAnswer.map { $0.duration(to: time) >= step * answers } ?? false
    }
}

/// The backend's place routes (functions/src/places.ts and knownPlaces.ts). It asks Google and Wikipedia, and knows
/// which kinds of place belong to an interest, so there's no Google key in the app.
struct PlacesService: PlacesSource {
    /// The backend never sends more pins than this at a time.
    nonisolated static let mostPins = 20

    func known(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double, most: Int) async throws -> KnownPlaces {
        do {
            return try await ask("knownPlaces", Question(near: center, interest: interest, radius: radius, max: most)).known
        } catch BackendFailure.notThere {
            return KnownPlaces(places: try await pins(for: interest, around: center, radius: radius))   // as before the backend had this route
        }
    }

    func pins(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double) async throws -> [Place] {
        try await ask("mapPins", Question(near: center, interest: interest, radius: radius)).found
    }

    func popular(for interest: Interest, around center: CLLocationCoordinate2D) async throws -> [Place] {
        let found = try await ask("popularPlaces", Question(near: center, interest: interest)).found
        return Array(found.sorted { $0.score > $1.score }.prefix(12))
    }

    func search(_ query: String, near center: CLLocationCoordinate2D?) async throws -> [Place] {
        try await ask("searchPlaces", Question(near: center, query: query)).found
    }

    private func ask(_ route: String, _ question: Question) async throws -> Reply {
        try await Backend.post(route, question, timeout: 15)
    }

    // MARK: - Wire format

    private nonisolated struct Question: Encodable {
        let lat, lng: Double?
        let interest, query: String?
        let radius: Double?
        let max: Int?

        /// The center is rounded to about 100 meters: plenty for a search this wide, and it means we
        /// never send the exact spot a person is standing on.
        init(near center: CLLocationCoordinate2D?, interest: Interest? = nil, radius: Double? = nil, max: Int? = nil, query: String? = nil) {
            lat = center.map { ($0.latitude * 1_000).rounded() / 1_000 }
            lng = center.map { ($0.longitude * 1_000).rounded() / 1_000 }
            self.interest = interest?.rawValue
            self.radius = radius
            self.max = max
            self.query = query
        }
    }

    nonisolated struct Reply: Decodable {
        struct Item: Decodable {
            let id, name: String
            let lat, lng: Double
            let types: [String]
            /// Google's or Wikipedia's words for what it is, such as "Wine bar".
            let typeLabel, address: String?
            let rating: Double?
            let ratingCount: Int?

            var place: Place {
                Place(id: id, name: name, coordinate: .init(latitude: lat, longitude: lng), types: types,
                      address: address, kind: typeLabel, rating: rating, ratingCount: ratingCount)
            }
        }
        let places: [Item]
        /// Only /knownPlaces says this, and only when something is missing.
        let isPart: Bool?

        var found: [Place] { places.map(\.place) }
        var known: KnownPlaces { KnownPlaces(places: found, isPart: isPart ?? false) }
    }
}

/// Why places didn't come.
nonisolated enum PlacesProblem: Equatable, Sendable {
    case limited(ServerLimit), unavailable
    /// Our backend is there, but Google or Wikipedia didn't answer it.
    case unanswered

    init(_ error: Error) {
        self = switch error as? BackendFailure {
        case .limited(let limit)?: .limited(limit)
        case .refused?: .unanswered
        case .notThere?, nil: .unavailable
        }
    }

    /// The well-known places still come then.
    var isOutOfTokens: Bool { self == .limited(.monthly) }

    func title(or other: String) -> String { isOutOfTokens ? "Not enough tokens left" : other }

    var message: String {
        switch self {
        case .limited(.monthly): "Asking Google Maps takes a few. The best-known places are free."
        case .limited(let limit): limit.message
        case .unavailable: "Check your connection and try again."
        case .unanswered: "Something went wrong. Try again."
        }
    }
}
