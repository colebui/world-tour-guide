import Foundation
import Observation

/// What someone used of this month's tokens. The backend counts them, and says no once they're gone
/// (functions/src/tokens.ts). The app only shows them.
nonisolated struct TokenBalance: Equatable, Sendable {
    let used, limit: Int
    /// What took them. A kind that took none is missing.
    let uses: [TokenKind: Int]
    /// The most that one of a kind takes.
    let prices: [TokenKind: Int]

    var left: Int { max(0, limit - used) }
    /// Counted, but by none of the kinds: some work costs more than usual, and a newer backend may know more kinds.
    var others: Int { max(0, used - uses.values.reduce(0, +)) }

    /// The day on which everyone's tokens start over, such as "January 1". It begins at midnight UTC.
    static func startsOver(after now: Date = .now, locale: Locale = .current) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let next = calendar.dateInterval(of: .month, for: now)!.end
        return next.formatted(Date.FormatStyle(locale: locale, calendar: calendar, timeZone: .gmt).month(.wide).day())
    }
}

/// What takes tokens, the way people think of it. The backend tells more apart, such as a guide whose text was written
/// ahead (`PRICES` in functions/src/tokens.ts).
nonisolated enum TokenKind: CaseIterable, Sendable {
    case guide, famousGuide, area, venue, plan, map

    init?(action: String) {
        switch action {
        case "guide", "ready_guide": self = .guide
        case "famous_guide", "famous_ready_guide": self = .famousGuide
        case "area_search": self = .area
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
        let used, limit: Int
        let prices: [String: Int]
        let used_for: [String: Use]
    }

    init(from decoder: Decoder) throws {
        let reply = try Reply(from: decoder)
        func byKind(_ tokens: [String: Int], _ combine: (Int, Int) -> Int) -> [TokenKind: Int] {
            Dictionary(tokens.compactMap { action, n in TokenKind(action: action).map { ($0, n) } }, uniquingKeysWith: combine)
        }
        self.init(used: reply.used, limit: reply.limit, uses: byKind(reply.used_for.mapValues(\.tokens), +), prices: byKind(reply.prices, max))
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
    @ObservationIgnored private let source: any TokenSource

    init(source: any TokenSource) { self.source = source }

    /// Asks for the latest numbers. The ones from before stay until then, and also when this fails.
    func refresh() async {
        hasFailed = false
        do {
            let latest = try await source.balance()
            guard !Task.isCancelled else { return }   // it may be about someone who has just signed out
            if balance != latest { balance = latest }
            isAvailable = true
        } catch {
            guard !Task.isCancelled else { return }
            hasFailed = true
            isAvailable = error as? BackendFailure != .notThere
        }
    }

    /// Someone signed out, and this was about them.
    func forgetPerson() { balance = nil }
}
