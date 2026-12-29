import FirebaseAuth
import Foundation
import RevenueCat

/// The App Store, through RevenueCat, which also tells our server what someone has bought (functions/src/revenuecat.ts).
final class AppStoreShop: ShopSource {
    /// What RevenueCat calls having Plus or Pro.
    private static let entitlement = "plus"

    private var products: [String: StoreProduct] = [:]
    private var onPlan: ((Plan) -> Void)?
    private var authHandle: AuthStateDidChangeListenerHandle?
    private var updates: Task<Void, Never>?

    /// RevenueCat has its key (Secrets.swift).
    var isOpen: Bool { Purchases.isConfigured }

    func follow(_ onPlan: @escaping (Plan) -> Void) {
        guard isOpen else { return }
        self.onPlan = onPlan
        // RevenueCat uses the same ID as Firebase, so the server knows whose purchase it is.
        authHandle = Auth.auth().addStateDidChangeListener { [weak self] _, user in
            guard let uid = user?.uid else { return }
            Task { if let info = try? await Purchases.shared.logIn(uid).customerInfo { self?.apply(info) } }
        }
        updates = Task { [weak self] in
            for await info in Purchases.shared.customerInfoStream { self?.apply(info) }
        }
    }

    func offers(_ products: [String]) async -> [Offer] {
        let found = await Purchases.shared.products(products)
        for product in found { self.products[product.productIdentifier] = product }
        return found.map { Offer(id: $0.productIdentifier, price: $0.localizedPriceString, period: $0.subscriptionPeriod?.name) }
    }

    func buy(_ product: String) async throws -> Bool {
        guard let product = products[product] else { return false }
        do {
            let result = try await Purchases.shared.purchase(product: product)
            if !result.userCancelled { apply(result.customerInfo) }
            return !result.userCancelled
        } catch where (error as? ErrorCode) == .paymentPendingError {
            throw PurchaseIsWaiting()
        }
    }

    func restore() async throws { apply(try await Purchases.shared.restorePurchases()) }

    private func apply(_ info: CustomerInfo) {
        let access = info.entitlements[Self.entitlement]
        onPlan?(Plan(product: access?.isActive == true ? access?.productIdentifier : nil))
    }
}

private extension SubscriptionPeriod {
    var name: Offer.Period {
        switch unit {
        case .day: .day
        case .week: .week
        case .month: .month
        case .year: .year
        }
    }
}
