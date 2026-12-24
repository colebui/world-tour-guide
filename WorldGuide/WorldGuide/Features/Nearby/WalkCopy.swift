import Foundation

/// The words in an alert. Kept apart from UserNotifications so they can be tested.
nonisolated struct WalkCopy: Equatable, Sendable {
    var title: String
    var body: String
}

nonisolated extension WalkCopy {
    init(_ place: WalkCandidate, meters: Double) {
        let away = Self.away(meters)
        switch place.kind {
        case .event:
            title = place.reason ?? place.name
            body = Self.sentences(["\(place.name) is \(away)", place.listName.map { "It's on your \($0) list" }])
        case .hot:
            title = "\(place.name) is \(away)"
            body = Self.sentences([place.reason ?? "Trending right now", place.blurb ?? place.typeLabel])
        case .favorite:
            title = "\(place.name) is \(away)"
            body = Self.sentences([Self.savedLine(place), place.reason, place.blurb])
        case .popular:
            title = "\(place.name) is \(away)"
            body = Self.sentences([place.blurb ?? place.typeLabel, Self.ratingLine(place)])
        }
        if body.isEmpty { body = "Tap for the guide." }
    }

    /// "right here", "a minute away", "3 minutes away". Straight-line meters become walking minutes at
    /// 80 m a minute, plus 30% because streets aren't straight lines.
    static func away(_ meters: Double) -> String {
        if meters <= 40 { return "right here" }
        let minutes = max(1, Int((meters * 1.3 / 80).rounded()))
        return minutes == 1 ? "a minute away" : "\(minutes) minutes away"
    }

    private static func savedLine(_ place: WalkCandidate) -> String {
        guard let list = place.listName, !list.isEmpty else { return "One of your favorites" }
        return "On your \(list) list"
    }

    /// Also Google's required credit: ratings and place names come from Google Maps.
    private static func ratingLine(_ place: WalkCandidate) -> String? {
        guard let rating = place.rating else { return "Found on Google Maps" }
        let tenths = Int((rating * 10).rounded())
        return "Rated \(tenths / 10).\(tenths % 10) on Google Maps"
    }

    private static func sentences(_ parts: [String?]) -> String {
        parts.compactMap { part -> String? in
            guard let text = part?.trimmingCharacters(in: .whitespacesAndNewlines), let last = text.last else { return nil }
            return ".!?…".contains(last) ? text : text + "."
        }
        .joined(separator: " ")
    }
}
