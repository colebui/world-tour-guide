import CoreLocation
import Foundation
import Observation
import SwiftUI

/// What's hot and what's on, in the area Discover shows and at single places. Cards, rows and pins
/// read `levels` while drawing, so that is only a look-up and only changes when a level does.
@Observable
final class HeatStore {
    /// By place ID, for every place in today's answers.
    private(set) var levels: [String: HeatLevel] = [:]
    /// The area on screen, hottest first.
    private(set) var hot: [HotPlace] = []
    /// The area on screen, soonest first. What has ended since stays in here, so screens leave it out.
    private(set) var events: [LocalEvent] = []
    /// The backend is looking this area up, so more may arrive in a few minutes.
    private(set) var isLooking = false
    /// The backend would have to look this area up, but not for someone without a plan.
    private var needsPlan = false
    /// What Discover shows of both. While the backend looks, someone is using the rows below, and a list
    /// that opens, closes or grows would push those away under their finger. So Discover catches up
    /// when they come back, pull down or tap the card.
    private(set) var onDiscover = NowReply()
    /// Discover shows a card, because there was nothing yet when someone came.
    private(set) var hasCard = false
    /// False until the backend answers, so an older one without hot places and events is never offered.
    private(set) var isAvailable = false
    /// Searches someone asked for on a place's page, by place ID.
    private(set) var searches: [String: Search] = [:]

    enum Search: Equatable { case running, nothingFound, failed, limitReached, outOfTokens }

    private struct Answer { let reply: NowReply; let at: Date }
    /// About a kilometer across, so small moves don't ask again.
    private struct Area: Hashable {
        let latitude, longitude: Int
        init(_ c: CLLocationCoordinate2D) {
            latitude = Int((c.latitude * 100).rounded())
            longitude = Int((c.longitude * 100).rounded())
        }

        /// Whether an answer about this area is about a place too. The backend measures a little differently.
        func covers(_ place: Place) -> Bool {
            let center = CLLocationCoordinate2D(latitude: Double(latitude) / 100, longitude: Double(longitude) / 100)
            return center.distance(to: place.coordinate) < NearbyRequest.reach - 100
        }
    }

    /// The latest news about each hot place.
    private var known: [String: HotPlace] = [:]
    private var places: [String: Answer] = [:]
    @ObservationIgnored private var areas: [Area: Answer] = [:]
    @ObservationIgnored private var center: CLLocationCoordinate2D?
    /// The middle of the area `hot` and `events` are about.
    @ObservationIgnored private var shownCenter: CLLocationCoordinate2D?
    /// Where a short ride began. Nil once someone has come back to the screen since.
    @ObservationIgnored private var rodeFrom: CLLocationCoordinate2D?
    @ObservationIgnored private var asking: (area: Area, task: Task<Void, Never>)?
    /// When someone came, or came back.
    @ObservationIgnored private var cameAt: Date?
    /// Whether an answer has arrived since.
    @ObservationIgnored private var hasAnswer = false
    @ObservationIgnored private let source: any NowSource
    @ObservationIgnored private let waits: [Duration]
    @ObservationIgnored private let now: () -> Date

    /// Pauses before asking again, about eight minutes in all. The backend stops looking after that.
    private static let waits: [Duration] = [5, 8, 12, 18, 27, 40, 60, 60, 60, 60, 60, 60].map { .seconds($0) }
    /// An answer older than this is asked for again when someone comes back to it.
    private static let freshFor: TimeInterval = 15 * 60
    /// A flame goes out when nothing confirmed it for this long.
    private static let validFor: TimeInterval = 24 * 3_600
    /// By then someone is using the screen they came to.
    private static let settlesIn: TimeInterval = 5
    private var hasJustCome: Bool { cameAt.map { now().timeIntervalSince($0) < Self.settlesIn } ?? false }

    init(source: any NowSource, waits: [Duration]? = nil, now: @escaping () -> Date = { .now }) {
        self.source = source
        self.waits = waits ?? Self.waits
        self.now = now
    }

    func level(for placeID: String) -> HeatLevel? { levels[placeID] }

    func hot(at placeID: String) -> HotPlace? { known[placeID] }

    /// Something was found that waits behind the card.
    var hasNews: Bool { hasCard && !(hot.isEmpty && events.isEmpty) }

    /// For the pages behind Discover's rows. Once everything has cooled down or is over, they still list
    /// what the row showed when it was tapped, and not nothing.
    var hotOnPage: [HotPlace] { hot.isEmpty ? onDiscover.hot : hot }
    var eventsOnPage: [LocalEvent] { events.isEmpty ? onDiscover.events : events }

    /// The place's own answer looks further ahead, but the area's may be newer.
    func events(at placeID: String) -> [LocalEvent] {
        let own = places[placeID]?.reply.events ?? []
        return own.isEmpty ? events.filter { $0.place.id == placeID } : own
    }

    // MARK: - An area

    /// Moves to another area. What is known there shows at once, and is asked for again if it's old. After
    /// a short ride (`isClose`) someone may be reading the rows below Discover's lists. So those stay until
    /// that person comes back, for as long as they fit. In the first seconds nobody reads yet, and the phone
    /// often tells an old spot before the right one.
    func show(_ center: CLLocationCoordinate2D, isClose: Bool = false) {
        self.center = center
        if asking?.area != Area(center) { stopAsking() }
        if isClose, !hasJustCome, let start = rodeFrom ?? shownCenter, start.distance(to: center) < NearbyRequest.reach {
            rodeFrom = start
            return update()
        }
        if areas[Area(center)] == nil, (shownCenter?.distance(to: center) ?? .infinity) > NearbyRequest.reach {
            display(NowReply(), around: nil)   // another city. A few streets on, the list still fits.
        }
        refresh()
    }

    /// Shows everything there is, and asks for the area again if the last answer is old.
    func refresh() {
        guard center != nil else { return }
        cameAt = now()
        hasAnswer = false
        rodeFrom = nil
        update()
        showNews()
    }

    /// Takes over what is known about the area, and asks for it again if that's old.
    private func update() {
        guard let center else { return }
        let answer = areas[Area(center)]
        if let answer { display(answer.reply, around: center) }
        if asking != nil || answer.map(isGoodEnough) == true { return }
        asking = (Area(center), Task { await ask(about: center) })
    }

    /// Asks again in any case, and comes back when the answer is there. For pull to refresh.
    func reload() async {
        guard let center else { return }
        stopAsking()
        await askOnce(about: center)
        refresh()
    }

    /// Discover catches up with everything found so far.
    func showNews() {
        let all = NowReply(hot: hot, events: events, needsPlan: needsPlan)
        let hasNothingYet = isLooking && hot.isEmpty && events.isEmpty
        withAnimation(.appMedium) {
            if onDiscover != all { onDiscover = all }
            if hasCard != hasNothingYet { hasCard = hasNothingYet }
        }
    }

    /// Asks once, and then again for as long as the backend is still looking or doesn't answer.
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

    /// True when asking again makes sense: the backend is still looking, or it didn't answer.
    @discardableResult
    private func askOnce(about center: CLLocationCoordinate2D) async -> Bool {
        do {
            let reply = try await answer { try await source.around(center) }
            guard !Task.isCancelled else { return false }
            // Hours later, "still looking" is no news and must not replace what shows by then.
            areas[Area(center)] = reply == NowReply(looking: true) ? nil : Answer(reply: reply, at: now())
            if self.center.map(Area.init) == Area(center) { displayLate(reply, around: center) }   // someone may have moved on
            updateLevels()
            return reply.looking
        } catch {
            return error as? BackendFailure != .notThere && error as? BackendFailure != .limited(.daily)
        }
    }

    /// For when the app is left, too: what is asked after coming back shows at once.
    func stopAsking() {
        asking?.task.cancel()
        asking = nil
    }

    /// The first answer shows at once, but a card stays when there's nothing, and says so. What comes
    /// later waits, except for new hot places: at the end of their row they don't move anything. With a
    /// bad connection the first answer can be late too. Then it only shows if Discover has nothing, or
    /// still lists the last town.
    private func displayLate(_ reply: NowReply, around center: CLLocationCoordinate2D) {
        let isAwaited = hasJustCome && !hasAnswer
        let isElsewhere = rodeFrom == nil && shownCenter.map { Area($0) } != Area(center)
        hasAnswer = true
        display(reply, around: center)
        let hasRows = !onDiscover.hot.isEmpty || !onDiscover.events.upcoming(at: now()).isEmpty
        if hasCard ? isAwaited && hasNews : isAwaited || isElsewhere || !hasRows { return showNews() }
        let new = hot.filter { place in !onDiscover.hot.contains { $0.id == place.id } }
        if !onDiscover.hot.isEmpty, !new.isEmpty { withAnimation(.appMedium) { onDiscover.hot += new } }
    }

    private func display(_ reply: NowReply, around center: CLLocationCoordinate2D?) {
        shownCenter = center
        withAnimation(.appMedium) {
            if hot != reply.hot { hot = reply.hot }
            if events != reply.events { events = reply.events }
            if isLooking != reply.looking { isLooking = reply.looking }
        }
        needsPlan = reply.needsPlan
    }

    // MARK: - One place

    /// Finds out what is known about a place, for its page.
    func check(_ place: Place) {
        if [.limitReached, .outOfTokens].contains(searches[place.id]) { searches[place.id] = nil }   // by now it may be another day
        // Once tonight's karaoke is over, only the backend knows the next one.
        let isKnown = places[place.id].map { isGoodEnough($0) && !$0.reply.events.contains { $0.next(at: now()) == nil } } ?? false
        guard place.isLocated, !isKnown else { return }
        Task {
            guard let reply = try? await answer({ try await source.at(place) }) else { return }
            withAnimation(.appMedium) { places[place.id] = Answer(reply: reply, at: now()) }
            updateLevels()
        }
    }

    /// Has the backend look up what's on at a place. It goes on when the page is closed meanwhile.
    func findEvents(at place: Place) {
        guard searches[place.id] != .running else { return }
        Journey.log(.placeEventsSearched)
        withAnimation(.appMedium) { searches[place.id] = .running }
        Task {
            var outcome: Search?
            do {
                let found = try await answer { try await source.findEvents(at: place.id) }
                let heat = known[place.id].map { [$0] } ?? []
                outcome = found.isEmpty ? .nothingFound : nil
                Journey.log(.placeEventsAnswered, found.isEmpty ? .nothing : .found)
                withAnimation(.appMedium) { places[place.id] = Answer(reply: NowReply(hot: heat, events: found), at: now()) }
            } catch BackendFailure.limited(.daily) {
                outcome = .limitReached
                Journey.log(.placeEventsAnswered, .daily)
            } catch BackendFailure.limited(.monthly) {
                outcome = .outOfTokens
                Journey.log(.placeEventsAnswered, .monthly)
            } catch {
                outcome = .failed
                Journey.log(.placeEventsAnswered, .unavailable)
            }
            // Whoever asked may have signed out meanwhile.
            if searches[place.id] == .running { withAnimation(.appMedium) { searches[place.id] = outcome } }
        }
    }

    /// Someone signed out. Which places they looked up and what is left for today was about them.
    func forgetPerson() { searches = [:] }

    /// Someone has new tokens, so they can look places up again.
    func allowSearches() { searches = searches.filter { $0.value != .outOfTokens } }

    /// Someone has a plan now, so the backend looks areas up that it didn't before.
    func allowAreas() async {
        areas = areas.filter { !$0.value.reply.needsPlan }
        if needsPlan { await reload() }
    }

    // MARK: - Shared

    /// Notes along the way whether the backend can do this at all.
    private func answer<Reply>(_ request: () async throws -> Reply) async throws -> Reply {
        do {
            let reply = try await request()
            if !isAvailable { isAvailable = true }
            return reply
        } catch {
            if error as? BackendFailure == .notThere { isAvailable = false }
            throw error
        }
    }

    /// Recent, complete, and not from a moment when the backend was still looking.
    private func isGoodEnough(_ answer: Answer) -> Bool {
        !answer.reply.looking && now().timeIntervalSince(answer.at) < Self.freshFor
    }

    /// The latest answer about a place wins, its own or one about the area around it. When that doesn't
    /// say it's hot, it has cooled down. A full list may also have left it out, for being cooler than the
    /// last place on it.
    private func updateLevels() {
        let answers = areas.map { (area: Area?.some($0.key), place: String?.none, answer: $0.value) }
            + places.map { (area: Area?.none, place: String?.some($0.key), answer: $0.value) }
        let time = now()
        var latest: [String: HotPlace] = [:]
        for (area, place, answer) in answers.sorted(by: { $0.answer.at < $1.answer.at }) where time.timeIntervalSince(answer.at) < Self.validFor {
            if let place { latest[place] = nil }
            if let area {
                let coolest = answer.reply.hot.count < NearbyRequest.mostHot ? 0 : answer.reply.hot.last?.score ?? 0
                latest = latest.filter { $0.value.score <= coolest || !area.covers($0.value.place) }
            }
            for item in answer.reply.hot { latest[item.id] = item }
        }
        withAnimation(.appMedium) {
            if latest != known { known = latest }
            let levels = latest.mapValues(\.level)
            if levels != self.levels { self.levels = levels }
        }
    }
}
