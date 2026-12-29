/// What someone pays for, if anything. What comes with it is up to the server (functions/src/plans.ts).
nonisolated enum Plan: Comparable, Sendable {
    case free, plus, pro

    /// From the App Store's ID of a subscription. One that this version of the app doesn't know counts as Plus, as on the server.
    init(product: String?) {
        self = switch product {
        case nil: .free
        case let id? where id.hasPrefix("worldguide.pro."): .pro
        default: .plus
        }
    }

    /// Plus for someone without a plan too, because that's the one to tell them about.
    var name: String { self == .pro ? "World Guide Pro" : "World Guide Plus" }
}
