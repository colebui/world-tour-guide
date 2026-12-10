import SwiftUI

/// What a traveler is into. Drives the Explore tab's suggestion rows and is sent to the itinerary
/// chat so plans match the traveler. Raw values are part of the backend contract (chat.ts INTERESTS).
enum Interest: String, CaseIterable, Identifiable, Codable {
    case sightseeing, food, drinks, coffee, outdoors, museums, activities, nightlife, shopping

    var id: String { rawValue }

    /// Shown on by default the first time someone opens Explore.
    static let defaults: [Interest] = [.sightseeing, .food, .drinks, .outdoors]

    var label: String {
        switch self {
        case .sightseeing: return "Sightseeing"
        case .food: return "Food"
        case .drinks: return "Drinks"
        case .coffee: return "Coffee & sweets"
        case .outdoors: return "Walks & outdoors"
        case .museums: return "Museums & art"
        case .activities: return "Activities"
        case .nightlife: return "Nightlife"
        case .shopping: return "Shopping"
        }
    }

    /// Row heading in Explore, e.g. "Sightseeing in Lisbon".
    var rowTitle: String {
        switch self {
        case .sightseeing: return "Must-see sights"
        case .food: return "Places to eat"
        case .drinks: return "Where to drink"
        case .coffee: return "Coffee & sweets"
        case .outdoors: return "Walks & outdoors"
        case .museums: return "Museums & art"
        case .activities: return "Things to do"
        case .nightlife: return "Nightlife"
        case .shopping: return "Shopping"
        }
    }

    var symbol: String {
        switch self {
        case .sightseeing: return "binoculars.fill"
        case .food: return "fork.knife"
        case .drinks: return "wineglass.fill"
        case .coffee: return "cup.and.saucer.fill"
        case .outdoors: return "figure.walk"
        case .museums: return "paintpalette.fill"
        case .activities: return "ticket.fill"
        case .nightlife: return "moon.stars.fill"
        case .shopping: return "bag.fill"
        }
    }

    var tint: Color {
        switch self {
        case .sightseeing: return .blue
        case .food: return .red
        case .drinks: return .pink
        case .coffee: return .brown
        case .outdoors: return .green
        case .museums: return .purple
        case .activities: return .orange
        case .nightlife: return .indigo
        case .shopping: return .teal
        }
    }

    /// Google Places (New) Table A types for `includedTypes`.
    var placeTypes: [String] {
        switch self {
        case .sightseeing:
            return ["tourist_attraction", "historical_landmark", "monument", "cultural_landmark",
                    "historical_place", "observation_deck"]
        case .food: return ["restaurant"]
        case .drinks: return ["bar", "pub", "wine_bar", "cocktail_bar"]
        case .coffee: return ["cafe", "coffee_shop", "bakery", "dessert_shop"]
        case .outdoors: return ["park", "national_park", "hiking_area", "garden", "botanical_garden", "beach"]
        case .museums: return ["museum", "art_gallery"]
        case .activities: return ["amusement_park", "zoo", "aquarium", "bowling_alley", "water_park"]
        case .nightlife: return ["night_club", "live_music_venue", "comedy_club"]
        case .shopping: return ["shopping_mall", "market", "book_store", "gift_shop"]
        }
    }

    /// Long-standing types used if Google ever rejects one of the newer ones above (HTTP 400).
    var fallbackTypes: [String] {
        switch self {
        case .sightseeing: return ["tourist_attraction", "historical_landmark", "monument"]
        case .food: return ["restaurant"]
        case .drinks: return ["bar"]
        case .coffee: return ["cafe", "bakery"]
        case .outdoors: return ["park", "national_park"]
        case .museums: return ["museum", "art_gallery"]
        case .activities: return ["amusement_park", "zoo", "aquarium"]
        case .nightlife: return ["night_club"]
        case .shopping: return ["shopping_mall"]
        }
    }
}

/// A suggested place: the Place plus the Google rating info used to rank and show it.
struct Suggestion: Identifiable, Hashable {
    let place: Place
    let rating: Double?
    let ratingCount: Int?
    /// Google's localized type name, e.g. "Wine Bar".
    let kindLabel: String?

    var id: String { place.id }

    /// Bayesian-averaged rating: a 4.8 with 6 reviews shouldn't beat a 4.6 with 20,000.
    var score: Double {
        let prior = 4.2, weight = 50.0
        guard let rating, let count = ratingCount, count > 0 else { return prior - 0.5 }
        return (rating * Double(count) + prior * weight) / (Double(count) + weight)
    }

    var ratingText: String? {
        guard let rating else { return nil }
        let r = rating.formatted(.number.precision(.fractionLength(1)))
        guard let count = ratingCount else { return r }
        return "\(r) (\(count.formatted(.number.notation(.compactName))))"
    }
}
