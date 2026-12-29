import Foundation
import Observation

/// What someone has left for new guides, plans and look-ups. The backend counts it, and says no once it's gone
/// (functions/src/tokens.ts). The app only shows it.
nonisolated struct TokenBalance: Equatable, Sendable {
    /// This month's tokens. With a subscription a month goes from one payment to the next.
    let used, limit: Int
    /// When the month is over and new ones come.
    let resetsAt: Date
    /// Those for a start, and bought ones. They never expire, and wait until this month's are gone.
    let extra: Int
    /// What tokens went to this month, extra ones too. A kind that took none is missing.
    let uses: [TokenKind: Int]
    /// The most that one of a kind takes.
    let prices: [TokenKind: Int]
    /// What there is to buy, by the App Store's ID: the tokens that come with a month of each subscription, and with each pack.
    let plans, packs: [String: Int]

    var leftThisMonth: Int { max(0, limit - used) }
    var left: Int { leftThisMonth + extra }
    /// Counted, but by none of the kinds: some work costs more than usual, and a newer backend may know more kinds.
    var others: Int { max(0, used - uses.values.reduce(0, +)) }
    func tokens(with plan: Plan) -> Int? { plans.first { Plan(product: $0.key) == plan }?.value }

    /// The day by which new ones are there, such as "January 1". Without a subscription they come at midnight UTC, when
    /// it's still the day before in America.
    func nextDay(in zone: TimeZone = .current, locale: Locale = .current) -> String {
        let zone = zone.secondsFromGMT(for: resetsAt) < 0 ? .gmt : zone
        return resetsAt.formatted(Date.FormatStyle(locale: locale, timeZone: zone).month(.wide).day())
    }
}

/// What takes tokens, the way people think of it. The backend tells more apart, such as a guide whose text was written
/// ahead (`PRICES` in functions/src/tokens.ts).
nonisolated enum TokenKind: CaseIterable, Sendable {
    case guide, famousGuide, venue, plan, map

    init?(action: String) {
        switch action {
        case "guide", "ready_guide": self = .guide
        case "famous_guide", "famous_ready_guide": self = .famousGuide
        case "venue_search": self = .venue
        case "trip_plan": self = .plan
        case "map_pins", "popular_places", "place_search", "transit_route", "walk_nearby": self = .map
        default: return nil
        }
    }
}

/// As `/tokens` sends it (functions/src/tokenRoutes.ts).
nonisolated extension TokenBalance: Decodable {
    private struct Reply: Decodable {
        struct Use: Decodable { let tokens: Int }
        let used, limit, extra: Int
        let resets_at: String
        let used_for: [String: Use]
        let prices, plans, packs: [String: Int]
    }

    init(from decoder: Decoder) throws {
        let reply = try Reply(from: decoder)
        func byKind(_ tokens: [String: Int], _ combine: (Int, Int) -> Int) -> [TokenKind: Int] {
            Dictionary(tokens.compactMap { action, n in TokenKind(action: action).map { ($0, n) } }, uniquingKeysWith: combine)
        }
        self.init(used: reply.used, limit: reply.limit,
                  resetsAt: try Date(reply.resets_at, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)),
                  extra: reply.extra, uses: byKind(reply.used_for.mapValues(\.tokens), +), prices: byKind(reply.prices, max),
                  plans: reply.plans, packs: reply.packs)
    }
}

/// Where the balance comes from: our backend, or a made-up one in demo mode and tests.
protocol TokenSource {
    func balance() async throws -> TokenBalance
}

struct TokenService: TokenSource {
    func balance() async throws -> TokenBalance { try await Backend.post("tokens", [String: String]()) }
}

/// The balance that Settings shows.
@Observable
final class TokenStore {
    /// Nil until the backend has answered.
    private(set) var balance: TokenBalance?
    /// The last question got no answer.
    private(set) var hasFailed = false
    /// False once the backend has said that it doesn't count tokens yet.
    private(set) var isAvailable = true
    /// Someone has bought extra tokens, and this is how many they had before. Nil once the new ones are there.
    private var extraBefore: Int?
    /// Called when there are more than the last time.
    @ObservationIgnored var onMore: (() -> Void)?
    @ObservationIgnored private let source: any TokenSource
    @ObservationIgnored private let waits: [Duration]

    /// About two minutes. The backend hears of a purchase from RevenueCat, mostly within seconds.
    private static let waits: [Duration] = [1, 2, 3, 5, 8, 13, 21, 30, 40].map { .seconds($0) }

    init(source: any TokenSource, waits: [Duration]? = nil) {
        self.source = source
        self.waits = waits ?? Self.waits
    }

    /// They're paid for, but not here yet.
    var isExpectingMore: Bool { extraBefore != nil }

    /// Asks for the latest numbers. The ones from before stay until then, and also when this fails.
    func refresh() async {
        hasFailed = false
        do {
            let latest = try await source.balance()
            guard !Task.isCancelled else { return }   // it may be about someone who has just signed out
            let hasMore = balance.map { latest.left > $0.left } ?? false
            if balance != latest { balance = latest }
            if let extraBefore, latest.extra > extraBefore { self.extraBefore = nil }
            isAvailable = true
            if hasMore { onMore?() }
        } catch {
            guard !Task.isCancelled else { return }
            hasFailed = true
            isAvailable = error as? BackendFailure != .notThere
        }
    }

    /// Asks until the tokens that someone has just bought are there. If that takes longer, whoever looks next finds them.
    func waitForMore() async {
        extraBefore = balance?.extra ?? 0
        for wait in waits where isExpectingMore {
            try? await Task.sleep(for: wait)
            await refresh()
        }
    }

    /// Someone signed out, and this was about them.
    func forgetPerson() {
        balance = nil
        extraBefore = nil
    }
}
