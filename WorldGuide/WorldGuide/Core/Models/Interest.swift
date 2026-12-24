import SwiftUI

/// What someone is into. Drives Discover's rows, the map's filter chips and the trip planner.
/// Raw values are part of the backend contract (`INTERESTS` in functions/src/chat.ts).
nonisolated enum Interest: String, CaseIterable, Identifiable, Codable, Sendable {
    case sightseeing, food, drinks, coffee, outdoors, museums, activities, nightlife, shopping

    var id: String { rawValue }

    /// On by default until someone picks their own.
    static let defaults: [Interest] = [.sightseeing, .food, .drinks, .outdoors]

    /// Short name, for chips and tiles.
    var label: String {
        switch self {
        case .sightseeing: "Sights"
        case .food: "Food"
        case .drinks: "Drinks"
        case .coffee: "Coffee"
        case .outdoors: "Outdoors"
        case .museums: "Museums"
        case .activities: "Activities"
        case .nightlife: "Nightlife"
        case .shopping: "Shopping"
        }
    }

    /// Row heading in Discover.
    var rowTitle: String {
        switch self {
        case .sightseeing: "Must-see sights"
        case .food: "Places to eat"
        case .drinks: "Where to drink"
        case .coffee: "Coffee and sweets"
        case .outdoors: "Walks and outdoors"
        case .museums: "Museums and art"
        case .activities: "Things to do"
        case .nightlife: "Nightlife"
        case .shopping: "Shopping"
        }
    }

    var symbol: String {
        switch self {
        case .sightseeing: "binoculars.fill"
        case .food: "fork.knife"
        case .drinks: "wineglass.fill"
        case .coffee: "cup.and.saucer.fill"
        case .outdoors: "figure.walk"
        case .museums: "paintpalette.fill"
        case .activities: "ticket.fill"
        case .nightlife: "moon.stars.fill"
        case .shopping: "bag.fill"
        }
    }

    var tint: Color {
        switch self {
        case .sightseeing: .blue
        case .food: .orange
        case .drinks: .pink
        case .coffee: .brown
        case .outdoors: .green
        case .museums: .purple
        case .activities: .red
        case .nightlife: .indigo
        case .shopping: .teal
        }
    }

    /// The same color behind white text: Apple's high-contrast shades, so it's easy to read.
    var fill: Color {
        let hex: UInt32 = switch self {
        case .sightseeing: 0x1E6EF4
        case .food: 0xC55300
        case .drinks: 0xE7124D
        case .coffee: 0x956D51
        case .outdoors: 0x008932
        case .museums: 0xB02FC2
        case .activities: 0xE9152D
        case .nightlife: 0x564ADE
        case .shopping: 0x008198
        }
        return Color(hex: hex)
    }

    /// Google Places types to ask for.
    var placeTypes: [String] {
        switch self {
        case .sightseeing:
            ["tourist_attraction", "historical_landmark", "monument", "cultural_landmark",
             "historical_place", "observation_deck"]
        case .food: ["restaurant"]
        case .drinks: ["bar", "pub", "wine_bar", "cocktail_bar"]
        case .coffee: ["cafe", "coffee_shop", "bakery", "dessert_shop"]
        case .outdoors: ["park", "national_park", "hiking_area", "garden", "botanical_garden", "beach"]
        case .museums: ["museum", "art_gallery"]
        case .activities: ["amusement_park", "zoo", "aquarium", "bowling_alley", "water_park"]
        case .nightlife: ["night_club", "live_music_venue", "comedy_club"]
        case .shopping: ["shopping_mall", "market", "book_store", "gift_shop"]
        }
    }

    /// Long-standing types, used if Google ever rejects one of the newer ones above.
    var fallbackTypes: [String] {
        switch self {
        case .sightseeing: ["tourist_attraction", "historical_landmark", "monument"]
        case .food: ["restaurant"]
        case .drinks: ["bar"]
        case .coffee: ["cafe", "bakery"]
        case .outdoors: ["park", "national_park"]
        case .museums: ["museum", "art_gallery"]
        case .activities: ["amusement_park", "zoo", "aquarium"]
        case .nightlife: ["night_club"]
        case .shopping: ["shopping_mall"]
        }
    }
}
