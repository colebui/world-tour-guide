import Foundation

/// Walk mode in demo mode (`-demo`): made-up places, nothing saved or sent. The rest is real, so
/// alerts come in when the Simulator walks through Lisbon.
extension WalkMode {
    static func demo() -> WalkMode {
        // With a file, a test can close the app during a walk and open it again.
        let file = WalkStateFile(url: ProcessInfo.processInfo.environment["WALK_FILE"].map { .temporaryDirectory.appending(path: $0) })
        var state = file.load()
        if state.isOn { return WalkMode(file: file, source: DemoWalk(), state: state) }
        state.settings.quietHours = false   // so it can be tried at any hour
        let today = Calendar.current.startOfDay(for: .now)
        func remember(_ place: WalkCandidate, hours: Double) {
            let date = today.addingTimeInterval(hours * 3_600)
            state.memory.remember(WalkRecord(place, note: WalkCopy(place, meters: 200, at: date).note, at: date),
                                  key: "demo-history-\(place.placeID)")
        }
        remember(DemoWalk.concert(at: today.addingTimeInterval(-27.5 * 3_600)), hours: -28.5)
        remember(DemoWalk.candidate(DemoData.miradouro), hours: -7)
        remember(DemoWalk.hot, hours: -6.2)
        remember(DemoWalk.candidate(DemoData.carmo), hours: -5)
        return WalkMode(file: file, source: DemoWalk(), state: state)
    }
}

private struct DemoWalk: WalkSource {
    func popular(around point: GeoPoint, interests: [String]) async throws -> [WalkCandidate] {
        let types = Set(interests.compactMap(Interest.init(rawValue:)).flatMap(DemoData.types))
        return DemoData.places.filter { !types.isDisjoint(with: $0.types) }.map(Self.candidate)
    }

    func trending(around point: GeoPoint) async throws -> WalkTrends {
        WalkTrends(hot: [Self.hot], events: [Self.concert(at: .now.addingTimeInterval(3_600))])
    }

    func teasers(for placeIDs: [String]) async throws -> [WalkTeaser] { [] }

    static func candidate(_ place: Place) -> WalkCandidate {
        WalkCandidate(placeID: place.id, name: place.name, point: GeoPoint(place.coordinate), types: place.types,
                      kind: .popular, typeLabel: place.kind, rating: place.rating, ratingCount: place.ratingCount,
                      blurb: place == DemoData.carmo ? "It has stood without a roof since the 1755 earthquake." : nil)
    }

    static var hot: WalkCandidate {
        var place = candidate(DemoData.timeOut)
        place.kind = .hot
        place.reason = "Up a lot this week"
        return place
    }

    static func concert(at start: Date) -> WalkCandidate {
        var place = candidate(DemoData.gulbenkian)
        place.kind = .event
        place.event = .init(name: "Live music", title: "String Quartet in the Garden", startsAt: start)
        return place
    }
}
