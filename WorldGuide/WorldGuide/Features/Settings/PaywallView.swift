import RevenueCat
import SwiftUI

/// World Guide Plus: what it gives, what it costs, and the terms Apple asks every subscription to show.
struct PaywallView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var document: LegalPage.Document?

    var body: some View {
        let subscription = app.subscription
        NavigationStack {
            ScrollView {
                VStack(spacing: Space.xl) {
                    header
                    benefits
                }
                .padding(.horizontal, Space.gutter)
                .padding(.bottom, Space.xl)
                .frame(maxWidth: 560)
                .frame(maxWidth: .infinity)
            }
            .safeAreaBar(edge: .bottom) { purchase }
            .toolbar { CloseButton() }
        }
        .task { await subscription.loadPackages() }
        .onChange(of: subscription.isActive) { _, isActive in if isActive { dismiss() } }
        .sheet(item: $document) { document in
            NavigationStack { LegalPage(document: document).toolbar { CloseButton() } }
        }
        .accessibilityIdentifier("paywall")
    }

    private var header: some View {
        VStack(spacing: Space.m) {
            Image(systemName: "sparkles")
                .font(.system(size: 40, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 88, height: 88)
                .background(LinearGradient.brand, in: .rect(cornerRadius: Radius.card, style: .continuous))
            Text("World Guide Plus").font(.brand(.largeTitle)).accessibilityAddTraits(.isHeader)
            Text(app.account.needsPlus ? "You've used your \(AccountModel.freeDays) free days. Keep exploring with Plus."
                                       : "Every guide, every day.")
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .padding(.top, Space.s)
    }

    private var benefits: some View {
        VStack(alignment: .leading, spacing: Space.l) {
            benefit("headphones", "Unlimited guides", "Open and listen to as many as you like.")
            benefit("sparkles", "Trip planner", "Ask for a day out and get a real route.")
            benefit("heart.fill", "Saved everywhere", "Your lists follow you to every device.")
        }
        .card()
    }

    private func benefit(_ symbol: String, _ title: String, _ detail: String) -> some View {
        HStack(alignment: .top, spacing: Space.m) {
            Image(systemName: symbol).font(.title3).foregroundStyle(Color.brand).frame(width: 32)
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
            if !subscription.isAvailable {
                Text("Subscriptions aren't open yet. Check back soon.").font(.headline).padding(.vertical, Space.s)
            } else if subscription.packages.isEmpty {
                ProgressView().frame(height: 50)
            }
            ForEach(subscription.packages, id: \.identifier) { package in
                Button { Task { await subscription.buy(package) } } label: {
                    Text("Subscribe for \(package.storeProduct.localizedPriceString) \(package.period)")
                        .font(.headline)
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
                .controlSize(.extraLarge)
            }
            if subscription.isAvailable {
                Text("Renews automatically until you cancel, at least 24 hours before the period ends, in Settings under your name.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            HStack(spacing: Space.l) {
                if subscription.isAvailable { Button("Restore") { Task { await subscription.restore() } } }
                Button("Terms") { document = .terms }
                Button("Privacy") { document = .privacy }
            }
            .font(.footnote)
        }
        .padding(.horizontal, Space.gutter)
        .padding(.vertical, Space.s)
        .disabled(subscription.isWorking)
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
