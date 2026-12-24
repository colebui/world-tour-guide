import CoreLocation
import Foundation
import SwiftUI

/// A place someone can open a guide for. `id` is the Google place ID, which is also the backend's
/// cache key. Two places are the same place when their IDs match, whatever else we know about them.
nonisolated struct Place: Identifiable, Codable, Hashable, Sendable {
    let id: String
    let name: String
    let latitude: Double
    let longitude: Double
    let types: [String]
    var address: String?
    /// Google's name for what this is, e.g. "Wine bar".
    var kind: String?
    var rating: Double?
    var ratingCount: Int?

    init(id: String, name: String, coordinate: CLLocationCoordinate2D, types: [String],
         address: String? = nil, kind: String? = nil, rating: Double? = nil, ratingCount: Int? = nil) {
        self.id = id
        self.name = name
        latitude = coordinate.latitude
        longitude = coordinate.longitude
        self.types = types
        self.address = address
        self.kind = kind
        self.rating = rating
        self.ratingCount = ratingCount
    }

    static func == (lhs: Place, rhs: Place) -> Bool { lhs.id == rhs.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }

    var coordinate: CLLocationCoordinate2D { .init(latitude: latitude, longitude: longitude) }

    /// False when we were handed a place ID without a location, for example from an old notification.
    /// Distance, directions and the map are hidden for those.
    var isLocated: Bool {
        CLLocationCoordinate2DIsValid(coordinate) && !(latitude == 0 && longitude == 0)
    }

    /// True for cities, regions and countries, which move the map instead of opening a guide.
    var isArea: Bool { !Self.areaTypes.isDisjoint(with: types) }

    private static let areaTypes: Set<String> = [
        "locality", "sublocality", "administrative_area_level_1", "administrative_area_level_2",
        "administrative_area_level_3", "country", "political", "postal_code", "neighborhood",
    ]

    var category: PlaceCategory { PlaceCategory(types: types) }

    /// What to call this place under its name: Google's own wording when we have it.
    var kindLabel: String {
        if let kind, !kind.isEmpty { return kind }
        return category.label
    }

    /// Opens in Apple Maps on any phone, with or without this app. For sharing.
    var mapsLink: URL {
        var parts = URLComponents(string: "https://maps.apple.com/")!
        parts.queryItems = [URLQueryItem(name: "q", value: name)]
        if isLocated { parts.queryItems?.append(URLQueryItem(name: "ll", value: "\(latitude),\(longitude)")) }
        return parts.url!
    }

    /// Rating pulled toward 4.2 until enough people have voted, so 4.8 from 6 reviews
    /// doesn't beat 4.6 from 20,000.
    var score: Double {
        let prior = 4.2, weight = 50.0
        guard let rating, let ratingCount, ratingCount > 0 else { return prior - 0.5 }
        return (rating * Double(ratingCount) + prior * weight) / (Double(ratingCount) + weight)
    }
}

/// What kind of place this is, for its icon and color.
nonisolated enum PlaceCategory: String, CaseIterable, Sendable {
    case landmark, museum, worship, park, animals, food, coffee, drinks, nightlife, shopping, attraction, other

    /// Order matters: the first match wins, most tour-worthy first.
    init(types: [String]) {
        let has = Set(types)
        func any(_ values: String...) -> Bool { values.contains(where: has.contains) }
        if any("historical_landmark", "monument", "cultural_landmark", "historical_place", "castle") { self = .landmark }
        else if any("museum", "art_gallery") { self = .museum }
        else if any("church", "mosque", "synagogue", "hindu_temple", "place_of_worship") { self = .worship }
        else if any("park", "national_park", "garden", "botanical_garden", "hiking_area", "beach") { self = .park }
        else if any("zoo", "aquarium") { self = .animals }
        else if any("night_club", "live_music_venue", "comedy_club") { self = .nightlife }
        else if any("bar", "pub", "wine_bar", "cocktail_bar") { self = .drinks }
        else if any("cafe", "coffee_shop", "bakery", "dessert_shop") { self = .coffee }
        else if any("restaurant", "food") { self = .food }
        else if any("shopping_mall", "market", "book_store", "gift_shop") { self = .shopping }
        else if any("tourist_attraction", "amusement_park", "observation_deck", "water_park") { self = .attraction }
        else { self = .other }
    }

    var label: String {
        switch self {
        case .landmark: "Landmark"
        case .museum: "Museum"
        case .worship: "Place of worship"
        case .park: "Park"
        case .animals: "Zoo or aquarium"
        case .food: "Restaurant"
        case .coffee: "Café"
        case .drinks: "Bar"
        case .nightlife: "Nightlife"
        case .shopping: "Shopping"
        case .attraction: "Attraction"
        case .other: "Place"
        }
    }

    var symbol: String {
        switch self {
        case .landmark: "building.columns.fill"
        case .museum: "paintpalette.fill"
        case .worship: "building.2.fill"
        case .park: "tree.fill"
        case .animals: "pawprint.fill"
        case .food: "fork.knife"
        case .coffee: "cup.and.saucer.fill"
        case .drinks: "wineglass.fill"
        case .nightlife: "music.note"
        case .shopping: "bag.fill"
        case .attraction: "star.fill"
        case .other: "mappin"
        }
    }

    var tint: Color {
        switch self {
        case .landmark: .brown
        case .museum: .purple
        case .worship: .indigo
        case .park: .green
        case .animals: .teal
        case .food: .orange
        case .coffee: .brown
        case .drinks: .pink
        case .nightlife: .indigo
        case .shopping: .teal
        case .attraction: .blue
        case .other: .gray
        }
    }
}
