import Foundation

/// The words in an alert. Kept apart from UserNotifications so they can be tested.
nonisolated struct WalkCopy: Equatable, Sendable {
    var title: String
    var body: String
    /// Goes under the place's name in the list of recent alerts. No rating, because that goes out of
    /// date and Google doesn't let apps keep it.
    var note: String
}

nonisolated extension WalkCopy {
    init(_ place: WalkCandidate, meters: Double) {
        let away = Self.away(meters)
        title = "\(place.name) is \(away)"
        switch place.kind {
        case .event:
            title = place.reason ?? place.name
            body = Self.sentences(["\(place.name) is \(away)", place.listName.map { "It's on your \($0) list" }])
            note = title
        case .hot:
            body = Self.sentences([place.reason ?? "Trending right now", place.blurb ?? place.typeLabel])
            note = body
        case .favorite:
            body = Self.sentences([Self.savedLine(place), place.reason, place.blurb])
            note = body
        case .popular:
            note = Self.sentences([place.blurb ?? place.typeLabel ?? "Popular place"])
            body = Self.sentences([place.blurb ?? place.typeLabel, Self.ratingLine(place)])
        }
    }

    /// "right here", "a minute away", "3 minutes away". Straight-line meters become walking minutes at
    /// 80 m a minute, plus 30% because streets aren't straight lines.
    static func away(_ meters: Double) -> String {
        if meters <= 40 { return "right here" }
        let minutes = minutes(meters)
        return minutes == 1 ? "a minute away" : "\(minutes) minutes away"
    }

    static func minutes(_ meters: Double) -> Int { max(1, Int((meters * 1.3 / 80).rounded())) }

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

/// The status line on the Walk mode screen.
nonisolated extension WalkStatus {
    var title: String {
        func time(_ date: Date) -> String { date.formatted(date: .omitted, time: .shortened) }
        switch self {
        case .off: return "Off"
        case .starting: return "Finding your location"
        case .looking, .holding(.nothingNearby): return "Looking around you"
        case .paused(let until): return "Paused until \(time(until))"
        case .holding(.weakSignal): return "Waiting for a better signal"
        case .holding(.movingFast): return "Quiet while you're riding"
        case .holding(.quietHours(let until)): return until.map { "Quiet hours until \(time($0))" } ?? "Quiet hours"
        case .holding(.waiting(let until)): return until.map { "Next alert after \(time($0))" } ?? "Waiting a bit after the last alert"
        }
    }

    var symbol: String {
        switch self {
        case .off: return "figure.walk"
        case .starting: return "location"
        case .looking, .holding(.nothingNearby): return "location.fill"
        case .paused: return "pause.circle.fill"
        case .holding(.weakSignal): return "location.slash"
        case .holding(.movingFast): return "tram.fill"
        case .holding(.quietHours): return "moon.fill"
        case .holding(.waiting): return "clock.fill"
        }
    }
}
