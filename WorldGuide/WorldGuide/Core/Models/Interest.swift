import SwiftUI

/// What someone is into. Drives Discover's rows, the map's filter chips and the trip planner.
/// Raw values are part of the backend contract. Which kinds of place belong to each is decided there
/// (functions/src/interests.ts).
nonisolated enum Interest: String, CaseIterable, Identifiable, Codable, Sendable {
    case sightseeing, food, drinks, coffee, outdoors, museums, activities, nightlife, shopping

    var id: String { rawValue }

    /// On by default until someone picks their own.
    static let defaults: [Interest] = [.sightseeing, .food, .drinks, .outdoors]

    /// People write articles about these, so the well-known ones are there without asking Google. Hardly any café has one.
    var isSight: Bool {
        switch self {
        case .sightseeing, .outdoors, .museums, .activities: true
        case .food, .drinks, .coffee, .nightlife, .shopping: false
        }
    }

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

    /// The same color for behind white text.
    var fill: Color {
        switch self {
        case .sightseeing: .blueFill
        case .food: .orangeFill
        case .drinks: .pinkFill
        case .coffee: .brownFill
        case .outdoors: .greenFill
        case .museums: .purpleFill
        case .activities: .redFill
        case .nightlife: .indigoFill
        case .shopping: .tealFill
        }
    }
}
