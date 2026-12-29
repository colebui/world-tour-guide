import FirebaseAuth
import Foundation
import Observation
import RevenueCat

/// World Guide Plus purchases, through RevenueCat. This only runs the paywall. What a subscription
/// unlocks is decided by the server, from what RevenueCat tells it.
@Observable
final class SubscriptionModel {
    private(set) var packages: [Package] = []
    private(set) var isActive = false
    private(set) var isWorking = false
    private(set) var isLoadingPrices = false
    var errorMessage: String?

    private static let entitlement = "plus"
    @ObservationIgnored private var authHandle: AuthStateDidChangeListenerHandle?
    @ObservationIgnored private var updates: Task<Void, Never>?

    /// False until RevenueCat is set up. The paywall then explains instead of showing prices.
    var isAvailable: Bool { Purchases.isConfigured }

    init(isDemo: Bool = false) {
        guard !isDemo, Purchases.isConfigured else { return }
        // RevenueCat uses the same ID as Firebase, so the server knows whose purchase it is.
        authHandle = Auth.auth().addStateDidChangeListener { [weak self] _, user in
            guard let uid = user?.uid else { return }
            Task { await self?.follow(uid) }
        }
        updates = Task { [weak self] in
            for await info in Purchases.shared.customerInfoStream { self?.apply(info) }
        }
    }

    private func follow(_ uid: String) async {
        if let result = try? await Purchases.shared.logIn(uid) { apply(result.customerInfo) }
    }

    func loadPackages() async {
        guard isAvailable, packages.isEmpty, !isLoadingPrices else { return }
        isLoadingPrices = true
        errorMessage = nil
        defer { isLoadingPrices = false }
        packages = (try? await Purchases.shared.offerings().current?.availablePackages) ?? []
        if packages.isEmpty { errorMessage = "The App Store isn’t answering. Try again in a moment." }
    }

    func buy(_ package: Package) async {
        Journey.log(.plusSubscribeTapped, package.length)
        isWorking = true
        errorMessage = nil
        defer { isWorking = false }
        do {
            let result = try await Purchases.shared.purchase(package: package)
            Journey.log(result.userCancelled ? .plusCancelled : .plusSubscribed)
            if !result.userCancelled { apply(result.customerInfo) }
        } catch {
            Journey.log(.plusFailed)
            errorMessage = "The purchase didn’t go through. You weren’t charged."
        }
    }

    func restore() async {
        guard isAvailable else { return }
        Journey.log(.plusRestoreTapped)
        isWorking = true
        errorMessage = nil
        defer { isWorking = false }
        do {
            apply(try await Purchases.shared.restorePurchases())
            if isActive { Journey.log(.plusRestored) }
            else { errorMessage = "No active subscription was found for this Apple Account." }
        } catch {
            errorMessage = "Couldn’t check for purchases. Try again."
        }
    }

    private func apply(_ info: CustomerInfo) {
        isActive = info.entitlements[Self.entitlement]?.isActive == true
    }
}

private extension Package {
    /// How long someone pays for at once, for the journey.
    var length: Journey.Detail {
        switch storeProduct.subscriptionPeriod?.unit {
        case .week: .week
        case .year: .year
        default: .month
        }
    }
}
