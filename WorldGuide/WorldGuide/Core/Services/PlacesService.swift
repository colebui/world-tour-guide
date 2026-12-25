import CoreLocation
import Foundation

/// Where places come from. The app uses our backend; demo mode and tests use made-up places.
protocol PlacesSource {
    /// Pins for the map: up to 20 places of one kind, or sights.
    func pins(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double) async throws -> [Place]
    /// The best-known places for one interest, best first, with ratings.
    func popular(for interest: Interest, around center: CLLocationCoordinate2D) async throws -> [Place]
    /// Cities or places matching what someone typed, the ones near `center` first.
    func search(_ query: String, near center: CLLocationCoordinate2D?) async throws -> [Place]
}

/// The backend's place routes (functions/src/places.ts). It asks Google and knows which kinds of
/// place belong to an interest, so there's no Google key in the app.
struct PlacesService: PlacesSource {
    /// The backend never sends more pins than this at a time.
    nonisolated static let mostPins = 20

    func pins(for interest: Interest?, around center: CLLocationCoordinate2D, radius: Double) async throws -> [Place] {
        try await ask("mapPins", Question(near: center, interest: interest, radius: radius))
    }

    func popular(for interest: Interest, around center: CLLocationCoordinate2D) async throws -> [Place] {
        let found = try await ask("popularPlaces", Question(near: center, interest: interest))
        return Array(found.sorted { $0.score > $1.score }.prefix(12))
    }

    func search(_ query: String, near center: CLLocationCoordinate2D?) async throws -> [Place] {
        try await ask("searchPlaces", Question(near: center, query: query))
    }

    private func ask(_ route: String, _ question: Question) async throws -> [Place] {
        let reply: Reply = try await Backend.post(route, question, timeout: 15)
        return reply.places.map(\.place)
    }

    // MARK: - Wire format

    private nonisolated struct Question: Encodable {
        let lat, lng: Double?
        let interest, query: String?
        let radius: Double?

        /// The center is rounded to about 100 meters: plenty for a search this wide, and it means we
        /// never send the exact spot a person is standing on.
        init(near center: CLLocationCoordinate2D?, interest: Interest? = nil, radius: Double? = nil, query: String? = nil) {
            lat = center.map { ($0.latitude * 1_000).rounded() / 1_000 }
            lng = center.map { ($0.longitude * 1_000).rounded() / 1_000 }
            self.interest = interest?.rawValue
            self.radius = radius
            self.query = query
        }
    }

    nonisolated struct Reply: Decodable {
        struct Item: Decodable {
            let id, name: String
            let lat, lng: Double
            let types: [String]
            /// Google's words for what it is, such as "Wine bar".
            let typeLabel, address: String?
            let rating: Double?
            let ratingCount: Int?

            var place: Place {
                Place(id: id, name: name, coordinate: .init(latitude: lat, longitude: lng), types: types,
                      address: address, kind: typeLabel, rating: rating, ratingCount: ratingCount)
            }
        }
        let places: [Item]
    }
}

extension Error {
    /// What to tell someone whose places didn't load.
    var whyNoPlaces: String {
        if case .limited(let limit)? = self as? BackendFailure { limit.message } else { "Check your connection and try again." }
    }
}
