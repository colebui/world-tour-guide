import Foundation

/// Walk mode in demo mode (`-demo`): made-up places, nothing saved or sent. The rest is real, so
/// alerts come in when the Simulator walks through Lisbon.
extension WalkMode {
    static func demo() -> WalkMode {
        var state = WalkState()
        state.settings.quietHours = false   // so it can be tried at any hour
        let today = Calendar.current.startOfDay(for: .now)
        for (place, hours, meters) in [(DemoWalk.concert, -28.5, 240.0), (DemoWalk.candidate(DemoData.miradouro), -7.0, 120.0),
                                       (DemoWalk.hot, -6.2, 180.0)] {
            let record = WalkRecord(id: UUID(), date: today.addingTimeInterval(hours * 3_600), kind: place.kind, candidateID: place.id,
                                    placeID: place.placeID, name: place.name, point: place.point, types: place.types,
                                    note: WalkCopy(place, meters: meters).note)
            state.memory.remember(record, key: "demo-history-\(place.id)")
        }
        return WalkMode(file: WalkStateFile(url: nil), source: DemoWalk(), state: state)
    }
}

private struct DemoWalk: WalkSource {
    func popular(around point: GeoPoint, interests: [String]) async throws -> [WalkCandidate] {
        let types = Set(interests.compactMap(Interest.init(rawValue:)).flatMap(\.placeTypes))
        return DemoData.places.filter { !types.isDisjoint(with: $0.types) }.map(Self.candidate)
    }

    func trending(around point: GeoPoint) async throws -> (hot: [WalkCandidate], events: [WalkCandidate]) {
        ([Self.hot], [Self.concert])
    }

    func teasers(for placeIDs: [String]) async throws -> [WalkTeaser] { [] }

    static func candidate(_ place: Place) -> WalkCandidate {
        WalkCandidate(id: place.id, placeID: place.id, name: place.name, point: GeoPoint(place.coordinate), types: place.types,
                      kind: .popular, typeLabel: place.kind, rating: place.rating, ratingCount: place.ratingCount,
                      blurb: place == DemoData.carmo ? "It has stood without a roof since the 1755 earthquake." : nil)
    }

    static var hot: WalkCandidate {
        var place = candidate(DemoData.timeOut)
        place.kind = .hot
        place.reason = "Up a lot this week"
        return place
    }

    static var concert: WalkCandidate {
        var place = candidate(DemoData.gulbenkian)
        place.kind = .event
        place.reason = "Garden concert starts soon"
        place.eventID = "demo-concert"
        place.startsAt = .now.addingTimeInterval(3_600)
        return place
    }
}
