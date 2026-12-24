import CoreLocation
import Foundation
import Observation
import SwiftUI

/// What's hot and what's on, in the area Discover shows and at single places. Cards, rows and pins
/// read `levels` while drawing, so that is only a look-up and only changes when a level does.
@Observable
final class HeatStore {
    /// By place ID, for every place seen since the app started.
    private(set) var levels: [String: HeatLevel] = [:]
    /// The area on screen, hottest first.
    private(set) var hot: [HotPlace] = []
    /// The area on screen, soonest first.
    private(set) var events: [LocalEvent] = []
    /// The backend is looking this area up, so more may arrive in a minute or two.
    private(set) var isLooking = false
    /// False when the backend doesn't have hot places and events yet.
    private(set) var isAvailable = true
    /// Searches someone asked for on a place's page, by place ID.
    private(set) var searches: [String: Search] = [:]

    enum Search: Equatable { case running, nothingFound, failed, limitReached }

    private struct Answer { let reply: NowReply; let at = Date.now }
    /// About a kilometer across, so small moves don't ask again.
    private struct Area: Hashable {
        let latitude, longitude: Int
        init(_ c: CLLocationCoordinate2D) {
            latitude = Int((c.latitude * 100).rounded())
            longitude = Int((c.longitude * 100).rounded())
        }
    }

    private var places: [String: Answer] = [:]
    @ObservationIgnored private var areas: [Area: Answer] = [:]
    @ObservationIgnored private var center: CLLocationCoordinate2D?
    @ObservationIgnored private var asking: (area: Area, task: Task<Void, Never>)?
    @ObservationIgnored private let source: any NowSource
    @ObservationIgnored private let waits: [Duration]

    /// Pauses before asking again while the backend is looking, about three minutes in all.
    private static let waits: [Duration] = [5, 8, 12, 18, 27, 40, 60].map { .seconds($0) }
    /// An answer older than this is asked for again when someone comes back to it.
    private static let freshFor: TimeInterval = 15 * 60

    init(source: any NowSource, waits: [Duration]? = nil) {
        self.source = source
        self.waits = waits ?? Self.waits
    }

    func level(for placeID: String) -> HeatLevel? { levels[placeID] }

    func hot(at placeID: String) -> HotPlace? {
        places[placeID]?.reply.hot.first ?? hot.first { $0.id == placeID }
    }

    func events(at placeID: String) -> [LocalEvent] {
        places[placeID]?.reply.events ?? events.filter { $0.place.id == placeID }
    }

    // MARK: - An area

    /// Moves to another area: what is known there shows at once, then the latest is asked for.
    func show(_ center: CLLocationCoordinate2D) {
        self.center = center
        if asking?.area != Area(center) { stopAsking() }
        display(areas[Area(center)]?.reply ?? NowReply())
        refresh()
    }

    /// Asks for the area again if the last answer is old.
    func refresh() {
        guard let center, asking == nil else { return }
        let area = Area(center)
        if let known = areas[area], !known.reply.looking, isFresh(known) { return }
        asking = (area, Task { await ask(about: center) })
    }

    /// Asks again in any case, and comes back when the answer is there. For pull to refresh.
    func reload() async {
        guard let center else { return }
        stopAsking()
        await askOnce(about: center)
        refresh()
    }

    /// Asks once, and then again for as long as the backend says it's still looking.
    private func ask(about center: CLLocationCoordinate2D) async {
        var waits = self.waits[...]
        while await askOnce(about: center), let wait = waits.popFirst() {
            try? await Task.sleep(for: wait)
            if Task.isCancelled { return }
        }
        guard !Task.isCancelled else { return }
        asking = nil
        if isLooking { isLooking = false }
    }

    /// True while the backend is still looking, so asking again makes sense.
    @discardableResult
    private func askOnce(about center: CLLocationCoordinate2D) async -> Bool {
        guard let reply = await answer({ try await source.around(center) }), !Task.isCancelled else { return false }
        let area = Area(center)
        areas[area] = Answer(reply: reply)
        if self.center.map(Area.init) == area { display(reply) }   // someone may have moved on meanwhile
        updateLevels()
        return reply.looking
    }

    private func stopAsking() {
        asking?.task.cancel()
        asking = nil
    }

    private func display(_ reply: NowReply) {
        withAnimation(.appMedium) {
            if hot != reply.hot { hot = reply.hot }
            if events != reply.events { events = reply.events }
            if isLooking != reply.looking { isLooking = reply.looking }
        }
    }

    // MARK: - One place

    /// Finds out what is known about a place, for its page.
    func check(_ place: Place) {
        guard place.isLocated, !(places[place.id].map(isFresh) ?? false) else { return }
        Task {
            guard let reply = await answer({ try await source.at(place) }) else { return }
            withAnimation(.appMedium) { places[place.id] = Answer(reply: reply) }
            updateLevels()
        }
    }

    /// Has the backend look up what's on at a place. It goes on when the page is closed meanwhile.
    func findEvents(at place: Place) {
        guard searches[place.id] != .running else { return }
        withAnimation(.appMedium) { searches[place.id] = .running }
        Task {
            var outcome: Search?
            do {
                let found = try await source.findEvents(at: place.id)
                places[place.id] = Answer(reply: NowReply(hot: places[place.id]?.reply.hot ?? [], events: found))
                outcome = found.isEmpty ? .nothingFound : nil
            } catch {
                outcome = error as? BackendFailure == .limitReached ? .limitReached : .failed
            }
            withAnimation(.appMedium) { searches[place.id] = outcome }
        }
    }

    // MARK: - Shared

    /// Nil when there's no answer.
    private func answer(_ request: () async throws -> NowReply) async -> NowReply? {
        do {
            let reply = try await request()
            if !isAvailable { isAvailable = true }
            return reply
        } catch {
            if error as? BackendFailure == .notThere { isAvailable = false }
            return nil
        }
    }

    private func isFresh(_ answer: Answer) -> Bool { answer.at.timeIntervalSinceNow > -Self.freshFor }

    private func updateLevels() {
        let known = (Array(areas.values) + Array(places.values)).sorted { $0.at < $1.at }
        var latest: [String: HeatLevel] = [:]
        for place in known.flatMap(\.reply.hot) { latest[place.id] = place.level }
        if latest != levels { levels = latest }
    }
}
