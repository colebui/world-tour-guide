import CoreLocation
import Foundation
@testable import WorldGuide

/// A place in Lisbon unless told otherwise.
func makePlace(_ name: String, id: String? = nil, latitude: Double = 38.71, longitude: Double = -9.14,
               types: [String] = ["museum"], rating: Double? = nil, count: Int? = nil) -> Place {
    Place(id: id ?? name.lowercased(), name: name, coordinate: .init(latitude: latitude, longitude: longitude),
          types: types, rating: rating, ratingCount: count)
}

/// Answers from a list and counts how often it was asked.
@MainActor
final class FakePlaces: PlacesSource {
    var places: [Place] = []
    var error: Error?
    private(set) var nearbyCalls = 0
    private(set) var popularCalls: [Interest] = []

    func nearby(types: [String], around center: CLLocationCoordinate2D, radius: Double) async throws -> [Place] {
        nearbyCalls += 1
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

/// Plays back the same events for every place.
@MainActor
final class FakeGuides: GuideSource {
    var events: [ContentEvent] = []
    var ahead = GuidesAhead()
    var error: Error?
    private(set) var calls = 0
    private(set) var askedAhead: [[String]] = []

    func stream(for place: Place, locality: String?) -> AsyncThrowingStream<ContentEvent, Error> {
        calls += 1
        let events = events, error = error
        return AsyncThrowingStream { continuation in
            events.forEach { continuation.yield($0) }
            continuation.finish(throwing: error)
        }
    }

    func written(for placeIDs: [String]) async throws -> GuidesAhead {
        askedAhead.append(placeIDs)
        if let error { throw error }
        return ahead
    }

    static func content(for placeID: String = "x", audio: String? = nil, photos: [String] = []) -> PlaceContent {
        PlaceContent(placeId: placeID, tone: nil, summary: "Short.", tourGuideIntro: "Welcome in.",
                     notificationBlurb: nil, notifyWorthy: nil, richnessScore: nil, tags: nil, history: "Old.",
                     funFacts: ["One.", "Two."], stories: [.init(title: "The ghost", body: "Boo.")], details: nil,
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
    private(set) var asked: [[PlannerTurn]] = []

    func reply(to turns: [PlannerTurn], about trip: PlannerTrip) -> AsyncThrowingStream<String, Error> {
        asked.append(turns)
        let words = words, error = error
        return AsyncThrowingStream { continuation in
            words.forEach { continuation.yield($0) }
            continuation.finish(throwing: error)
        }
    }
}

/// Waits until something becomes true, for work that finishes on its own time.
@MainActor
func eventually(_ condition: () -> Bool) async -> Bool {
    for _ in 0..<200 {
        if condition() { return true }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return condition()
}
