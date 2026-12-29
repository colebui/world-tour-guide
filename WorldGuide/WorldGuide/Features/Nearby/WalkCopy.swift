import Foundation

/// The words in an alert. Kept apart from UserNotifications so they can be tested.
nonisolated struct WalkCopy: Equatable, Sendable {
    var title: String
    /// What it is and how far away. It has its own line, because a banner shows only two of the body.
    var subtitle: String
    var body: String
    /// Goes under the place's name in the list of recent alerts. No rating, because that goes out of
    /// date and Google doesn't let apps keep it.
    var note: String
}

nonisolated extension WalkCopy {
    /// The title is only the name: it has one line, and a long name would push out anything after it.
    /// The time zone and the locale are the phone's, except in tests.
    init(_ place: WalkCandidate, meters: Double, at now: Date, zone: TimeZone = .current, locale: Locale = .current) {
        func clock(_ date: Date) -> String { date.clockTime(in: zone, locale: locale) }
        let away = Self.away(meters, isLarge: place.isLarge), distance = away.prefix(1).uppercased() + away.dropFirst()
        title = place.name
        subtitle = place.typeLabel.map { "\($0), \(away)" } ?? distance

        switch place.kind {
        case .popular:
            body = Self.sentences([place.blurb, Self.reputation(place)])
            note = Self.sentences([place.blurb ?? place.typeLabel ?? "Popular place"])
        case .hot:
            let reason = place.reason ?? "Trending right now"
            body = Self.sentences([reason, place.blurb])
            note = Self.sentences([reason, place.blurb ?? place.typeLabel])
        case .favorite:
            let saved = place.listName.map { "On your list “\($0)”" } ?? "One of your favorites"
            let isOn = place.event.map { "\($0.name) \($0.startsAt > now ? "starts" : "on") \(Self.time($0, at: now, clock))\(Self.titled($0))" }
            body = Self.sentences([saved, isOn, place.reason, place.blurb])
            note = Self.sentences([saved, place.event.map { Self.shortly($0, at: now, clock) }, place.reason, place.blurb])
        case .event:
            guard let event = place.event else { body = ""; note = ""; return }
            title = event.name
            subtitle = "\(distance) at \(place.name)"   // a long name would push out what comes after it
            let start = event.startsAt > now ? "Starts" : "On"
            body = Self.sentences(["\(start) \(Self.time(event, at: now, clock))\(Self.titled(event))",
                                   place.listName.map { "\(place.name) is on your list “\($0)”" }])
            note = Self.sentences([Self.shortly(event, at: now, clock)])
        }
    }

    /// "at 8 PM", and once it's on "until 11 PM" or "now".
    private static func time(_ event: WalkCandidate.Event, at now: Date, _ clock: (Date) -> String) -> String {
        if event.startsAt > now { return "at \(clock(event.startsAt))" }
        return event.endsAt.map { "until \(clock($0))" } ?? "now"
    }

    /// "Karaoke at 8 PM", which still reads right in the list of recent alerts the next day.
    private static func shortly(_ event: WalkCandidate.Event, at now: Date, _ clock: (Date) -> String) -> String {
        let when = event.startsAt <= now && event.endsAt == nil ? "" : " \(time(event, at: now, clock))"
        return event.name + when + titled(event)
    }

    /// ": Monday Jazz Jam", or nothing.
    private static func titled(_ event: WalkCandidate.Event) -> String { event.title.map { ": \($0)" } ?? "" }

    /// "right here", "a minute away", "3 minutes away". Straight-line meters become walking minutes at
    /// 80 m a minute, plus 30% because streets aren't straight lines. Google gives one point per place,
    /// so for a park, whose middle may be far from where someone stands in it, it's only "close by".
    static func away(_ meters: Double, isLarge: Bool = false) -> String {
        if meters <= 40 { return "right here" }
        if isLarge { return "close by" }
        let minutes = minutes(meters)
        return minutes == 1 ? "a minute away" : "\(minutes) minutes away"
    }

    static func minutes(_ meters: Double) -> Int { max(1, Int((meters * 1.3 / 80).rounded())) }

    /// Also Google's required credit for what comes from Google Maps. Sights don't: they have neither a rating nor hours.
    private static func reputation(_ place: WalkCandidate) -> String? {
        if let rating = place.rating {
            let tenths = Int((rating * 10).rounded())
            return "Rated \(tenths / 10).\(tenths % 10) on Google Maps"
        }
        if place.hours != nil { return "Found on Google Maps" }
        return place.blurb == nil ? "One of the best-known places around here" : nil
    }

    private static func sentences(_ parts: [String?]) -> String {
        parts.compactMap { part -> String? in
            guard let text = part?.trimmingCharacters(in: .whitespacesAndNewlines), let first = text.first, let last = text.last else { return nil }
            return first.uppercased() + text.dropFirst() + (".!?…".contains(last) ? "" : ".")
        }
        .joined(separator: " ")
    }
}

private nonisolated extension WalkCandidate {
    var isLarge: Bool {
        !Set(types).isDisjoint(with: ["amusement_park", "beach", "botanical_garden", "city_park", "garden", "hiking_area", "national_park",
                                      "nature_preserve", "park", "state_park", "wildlife_park", "wildlife_refuge", "zoo"])
    }
}

/// News about Walk mode itself, for when the alerts stop.
nonisolated enum WalkNotice: Equatable, Sendable {
    /// The timer ended the walk.
    case ended(hours: Int)
    /// World Guide was closed during a walk, by iOS or by the person.
    case closed(until: Date?)
    /// The location was switched off, or "Allow Once" has run out.
    case locationOff
    /// It's on, but no position has come in for a while.
    case noLocation

    var title: String {
        switch self {
        case .ended, .locationOff: return "Walk mode is off"
        case .closed: return "Walk mode stopped"
        case .noLocation: return "Walk mode is waiting"
        }
    }

    var body: String {
        switch self {
        case .ended(let hours): return "It turned itself off after \(hours == 1 ? "an hour" : "\(hours) hours"). Open World Guide to start it again."
        case .closed(let end): return "Open World Guide to carry on\(end.map { " until \($0.clockTime())" } ?? ""). It was closed."
        case .locationOff: return "World Guide can’t use your location anymore. Open it to start again."
        case .noLocation: return "Your iPhone hasn’t found your location for a while. That’s normal underground. Anywhere else, open World Guide to try again."
        }
    }
}

/// The status line on the Walk mode screen.
nonisolated extension WalkStatus {
    var title: String {
        func time(_ date: Date) -> String { date.formatted(date: .omitted, time: .shortened) }
        switch self {
        case .off: return "Off"
        case .starting: return "Finding your location"
        case .looking: return "Looking around you"
        case .cannotLookUp(.offline): return "No internet to look up new places"
        case .cannotLookUp(.server): return "Can’t look up some places right now"
        case .cannotLookUp(.usedUp): return "No new popular places until tomorrow"
        case .waiting(let until, savedOnly: true): return "Until \(time(until)), only places you saved"
        case .waiting(let until, savedOnly: false): return "Next alert after \(time(until))"
        case .doneForToday(savedOnly: true): return "Until tomorrow, only places you saved"
        case .doneForToday(savedOnly: false): return "No more alerts until tomorrow"
        case .nothingChosen: return "Choose below what to hear about"
        case .paused(let until): return "Paused until \(time(until))"
        case .quiet(let until): return "Quiet hours until \(time(until))"
        case .weakSignal: return "Waiting for a better signal"
        case .riding: return "Quiet until you’re walking again"
        }
    }

    var symbol: String {
        switch self {
        case .off: return "figure.walk"
        case .starting: return "location"
        case .looking: return "location.fill"
        case .cannotLookUp(.offline): return "wifi.slash"
        case .cannotLookUp(.server): return "exclamationmark.icloud.fill"
        case .cannotLookUp(.usedUp), .doneForToday: return "checkmark.circle.fill"
        case .waiting: return "clock.fill"
        case .nothingChosen: return "bell.slash.fill"
        case .paused: return "pause.circle.fill"
        case .quiet: return "moon.fill"
        case .weakSignal: return "location.slash"
        case .riding: return "tram.fill"
        }
    }
}
