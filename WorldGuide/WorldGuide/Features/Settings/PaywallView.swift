import RevenueCat
import SwiftUI

/// World Guide Plus: what it gives, what it costs, and the terms Apple asks every subscription to show.
struct PaywallView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.verticalSizeClass) private var height
    @State private var document: LegalPage.Document?

    var body: some View {
        let subscription = app.subscription
        let isTight = textSize.isAccessibilitySize || height == .compact   // then the prices scroll along
        NavigationStack {
            ScrollView {
                VStack(spacing: Space.xl) {
                    header
                    benefits
                    if isTight { purchase }
                }
                .padding(.horizontal, Space.gutter)
                .padding(.bottom, Space.xl)
                .frame(maxWidth: 560)
                .frame(maxWidth: .infinity)
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { if !isTight { purchase.fadesPageBehind(.page) } }
            .background(Color.page)
            .toolbar { CloseButton() }
        }
        .task { await loadPrices() }
        .onChange(of: subscription.isActive) { _, isActive in if isActive { dismiss() } }
        .sheet(item: $document) { document in
            NavigationStack { LegalPage(document: document).toolbar { CloseButton() } }.solidTitleBar()
        }
        .accessibilityIdentifier("paywall")
    }

    private func loadPrices() async {
        let subscription = app.subscription
        await subscription.loadPackages()
        Journey.log(!subscription.isAvailable ? .plusNotOpen : subscription.packages.isEmpty ? .plusPricesFailed : .plusPricesShown)
    }

    private var header: some View {
        VStack(spacing: Space.m) {
            BrandMark()
            Text("World Guide Plus")
                .font(.brand(.largeTitle))
                .multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)
            Text(app.account.needsPlus ? "You’ve used your \(AccountModel.freeDays) free days. Keep exploring with Plus."
                                       : "Explore on any day you like.")
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .padding(.top, Space.s)
    }

    private var benefits: some View {
        VStack(alignment: .leading, spacing: Space.l) {
            benefit("headphones", "Guides every day", "Open and listen whenever you like. New guides use your monthly tokens.")
            benefit("sparkles", "Trip planner", "Ask for a day out and get a real route.")
        }
        .card()
    }

    private func benefit(_ symbol: String, _ title: String, _ detail: String) -> some View {
        HStack(alignment: .top, spacing: Space.m) {
            RowSymbol(name: symbol).font(.title3).foregroundStyle(Color.brand)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline)
                Text(detail).font(.subheadline).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var purchase: some View {
        let subscription = app.subscription
        return VStack(spacing: Space.s) {
            if let error = subscription.errorMessage {
                Text(error).font(.footnote).foregroundStyle(.red).multilineTextAlignment(.center)
            }
            if app.isPlusOnItsWay {
                note("Plus is turning on. This usually takes less than a minute.")
            } else if app.account.isSubscribed {
                note("You have World Guide Plus.")
            } else if !subscription.isAvailable {
                note("Subscriptions aren’t open yet. Check back soon.")
            } else {
                prices
            }
            HStack(spacing: Space.l) {
                if subscription.isAvailable { link("Restore") { Task { await subscription.restore() } } }
                link("Terms") { document = .terms }
                link("Privacy") { document = .privacy }
            }
        }
        .padding(.horizontal, Space.gutter)
        .padding(.top, Space.s)
        .disabled(subscription.isWorking)
    }

    @ViewBuilder private var prices: some View {
        let subscription = app.subscription
        if subscription.packages.isEmpty {
            if subscription.errorMessage == nil {
                ProgressView().frame(height: 50)
            } else {
                Button("Try again") {
                    Journey.log(.plusRetried)
                    Task { await loadPrices() }
                }
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
            }
        } else {
            ForEach(subscription.packages, id: \.identifier) { package in
                Button { Task { await subscription.buy(package) } } label: {
                    Text("Subscribe for \(package.storeProduct.localizedPriceString) \(package.period)")
                        .font(.headline)
                        .frame(maxWidth: .infinity)
                }
                .mainButton()
                .buttonBorderShape(.capsule)
                .controlSize(.extraLarge)
            }
            Text("Renews automatically. To stop it, cancel at least 24 hours before it renews. Open the Settings app, tap your name, then Subscriptions.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.headline).multilineTextAlignment(.center).padding(.vertical, Space.s)
    }

    private func link(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { Text(title).font(.footnote).frame(minWidth: 44, minHeight: 44).contentShape(.rect) }
    }
}

private extension Package {
    /// "a month", "a year"
    var period: String {
        switch storeProduct.subscriptionPeriod?.unit {
        case .day: "a day"
        case .week: "a week"
        case .month: "a month"
        case .year: "a year"
        default: ""
        }
    }
}
