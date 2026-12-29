import Foundation
import Observation

/// Something to buy, with its price in the person's own currency.
nonisolated struct Offer: Identifiable, Equatable, Sendable {
    enum Period: Sendable { case day, week, month, year }

    /// The App Store's ID, such as "worldguide.plus.monthly".
    let id: String
    /// "$4.99"
    let price: String
    /// How long a subscription goes on before it renews. Nil for tokens, which are paid for once.
    let period: Period?
}

/// Someone has to approve it first, such as a parent.
struct PurchaseIsWaiting: Error {}

/// Where things are sold: the App Store, or a made-up shop in demo mode and tests.
protocol ShopSource {
    /// False until there's something to buy at all.
    var isOpen: Bool { get }
    /// Tells which plan someone has, now and whenever that changes.
    func follow(_ onPlan: @escaping (Plan) -> Void)
    func offers(_ products: [String]) async -> [Offer]
    /// False when they changed their mind. Fails with `PurchaseIsWaiting` when it may still go through.
    func buy(_ product: String) async throws -> Bool
    func restore() async throws
}

/// World Guide Plus, World Guide Pro, and tokens to buy. This only sells them. What someone gets for it is decided by our
/// server, from what RevenueCat tells it.
@Observable
final class ShopModel {
    /// The plan someone has, as the App Store sees it. Our server hears of a new one a little later (`AccountModel.plan`).
    private(set) var plan = Plan.free
    private(set) var isLoading = false
    /// What someone is buying at the moment, or restoring.
    private(set) var isWorking = false
    var errorMessage: String?

    /// By the App Store's ID.
    private var offers: [String: Offer] = [:]
    @ObservationIgnored private let source: any ShopSource

    init(source: any ShopSource) {
        self.source = source
        source.follow { [weak self] plan in if self?.plan != plan { self?.plan = plan } }
    }

    /// False until RevenueCat is set up. The pages then say so instead of showing prices.
    var isOpen: Bool { source.isOpen }

    /// The ones of these products that the App Store has, the smallest first. `products` says how many tokens come with each.
    func offers(for products: [String: Int]) -> [(offer: Offer, tokens: Int)] {
        products.sorted { $0.value < $1.value }.compactMap { id, tokens in offers[id].map { ($0, tokens) } }
    }

    /// Gets the prices, unless they're here.
    func load(_ products: [String]) async {
        guard isOpen, !isLoading, products.isEmpty || products.contains(where: { offers[$0] == nil }) else { return }
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        for offer in await source.offers(products) { offers[offer.id] = offer }
        if offers.isEmpty { errorMessage = "The App Store isn’t answering. Try again in a moment." }
    }

    func subscribe(to offer: Offer) async {
        Journey.log(.plusSubscribeTapped, Plan(product: offer.id).detail)
        guard let isBought = await buy(offer) else { return Journey.log(.plusFailed) }
        Journey.log(isBought ? .plusSubscribed : .plusCancelled)
    }

    /// True once they're paid for.
    func buyTokens(_ offer: Offer, tokens: Int) async -> Bool {
        Journey.log(.tokensPackTapped, tokens)
        guard let isBought = await buy(offer) else {
            Journey.log(.tokensPackFailed)
            return false
        }
        Journey.log(isBought ? .tokensPackBought : .tokensPackCancelled)
        return isBought
    }

    /// Whether they bought it, or nil when it didn't work.
    private func buy(_ offer: Offer) async -> Bool? {
        isWorking = true
        errorMessage = nil
        defer { isWorking = false }
        do {
            return try await source.buy(offer.id)
        } catch {
            errorMessage = error is PurchaseIsWaiting ? "This is waiting for approval. You’ll get it as soon as that’s there."
                                                      : "The purchase didn’t go through. You weren’t charged."
            return nil
        }
    }

    func restore() async {
        Journey.log(.plusRestoreTapped)
        isWorking = true
        errorMessage = nil
        defer { isWorking = false }
        do {
            try await source.restore()
            if plan == .free { errorMessage = "No active subscription was found for this Apple Account." } else { Journey.log(.plusRestored) }
        } catch {
            errorMessage = "Couldn’t check for purchases. Try again."
        }
    }
}
