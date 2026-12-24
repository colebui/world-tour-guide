import Foundation

/// The backend said "not now". Which limit it was decides what the person reads. The limits
/// themselves are in functions/src: gate.ts, metering.ts and budget.ts.
nonisolated enum ServerLimit: Equatable, Sendable {
    /// Too many requests within a few seconds.
    case tooFast
    /// One person's limit for a day.
    case daily
    /// The limit for everyone behind the same Wi-Fi or mobile network.
    case network
    /// World Guide's own spending ceiling.
    case budget

    init?(status: Int, code: String?) {
        switch (status, code) {
        case (429, "daily_cap_reached"), (429, "daily_chat_cap_reached"): self = .daily
        case (429, "network_limit"): self = .network
        case (429, _): self = .tooFast
        case (503, "budget_reached"): self = .budget
        default: return nil
        }
    }

    var message: String {
        switch self {
        case .tooFast: "That was a lot at once. Try again in a few seconds."
        case .daily: "You've reached today's limit. Try again tomorrow."
        case .network: "Lots of people on this network are using World Guide. Try again in an hour."
        case .budget: "World Guide has reached its limit for now. Try again later."
        }
    }
}
