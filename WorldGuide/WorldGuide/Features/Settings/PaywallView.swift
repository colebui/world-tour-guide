import SwiftUI

/// World Guide Plus and World Guide Pro: what they give, what they cost, and the terms Apple asks every subscription to
/// show. Someone who has Plus can change to Pro here.
struct PaywallView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.verticalSizeClass) private var height
    @State private var picked: Plan?
    @State private var document: LegalPage.Document?

    var body: some View {
        let shop = app.shop
        let isTight = textSize.isAccessibilitySize || height == .compact   // then the button scrolls along
        NavigationStack {
            ScrollView {
                VStack(spacing: Space.xl) {
                    header
                    if canChoose { plans }   // first, or the second one is out of sight on most phones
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
        .onChange(of: shop.plan) { before, plan in if plan > before { dismiss() } }
        .sheet(item: $document) { document in
            NavigationStack { LegalPage(document: document).toolbar { CloseButton() } }.solidTitleBar()
        }
        .accessibilityIdentifier("paywall")
    }

    private func loadPrices() async {
        app.shop.errorMessage = nil
        await app.loadPrices()
        Journey.log(!app.shop.isOpen ? .plusNotOpen : offers.isEmpty ? .plusPricesFailed : .plusPricesShown)
    }

    /// The plan someone has now.
    private var current: Plan { app.account.plan }
    private var offers: [(offer: Offer, tokens: Int)] { app.shop.offers(for: app.tokens.balance?.plans ?? [:]) }
    /// The one the button is about: Plus, or the next one for someone who has that.
    private var chosen: (offer: Offer, tokens: Int)? {
        let larger = offers.filter { Plan(product: $0.offer.id) > current }
        return larger.first { Plan(product: $0.offer.id) == picked } ?? larger.first
    }
    private var canChoose: Bool { !app.isPlanOnItsWay && chosen != nil }

    // MARK: - What it gives

    private var header: some View {
        VStack(spacing: Space.m) {
            BrandMark(size: canChoose ? 64 : 88)
            Text(current == .free ? Plan.plus.name : Plan.pro.name)
                .font(.brand(.largeTitle))
                .multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)
            Text(current != .free ? "Everything in Plus, with more tokens every month."
                 : app.account.needsPlus ? "You’ve used your \(AccountModel.freeDays) free days. Keep exploring with Plus."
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
            benefit("flame.fill", "Hot places and events", "Find out what’s on, also where nobody has looked yet.")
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

    // MARK: - Which one

    private var plans: some View {
        VStack(spacing: Space.s) {
            ForEach(offers, id: \.offer.id) { offer, tokens in
                let plan = Plan(product: offer.id)
                PlanChoice(plan: plan, offer: offer, detail: detail(tokens), isCurrent: plan == current,
                           isChosen: offer == chosen?.offer) {
                    if offer != chosen?.offer { Journey.log(.plusPlanPicked, plan.detail) }
                    withAnimation(.appMedium) { picked = plan }
                }
            }
        }
    }

    /// "400 tokens a month, enough for about 20 new guides". Rounded down, because the planner and look-ups take some too.
    private func detail(_ tokens: Int) -> String {
        guard let price = app.tokens.balance?.prices[.guide], price > 0, tokens / price >= 10 else { return "\(tokens) tokens a month" }
        return "\(tokens) tokens a month, enough for about \(tokens / price / 10 * 10) new guides"
    }

    // MARK: - What it costs

    private var purchase: some View {
        let shop = app.shop
        return VStack(spacing: Space.s) {
            if let error = shop.errorMessage {
                Text(error).font(.footnote).foregroundStyle(.red).multilineTextAlignment(.center)
            }
            if app.isPlanOnItsWay {
                note("\(shop.plan.name) is turning on. This usually takes less than a minute.")
            } else if let chosen {
                button(for: chosen.offer)
            } else if current != .free {
                note("You have \(current.name).")
            } else if !shop.isOpen {
                note("Subscriptions aren’t open yet. Check back soon.")
            } else if shop.isLoading || shop.errorMessage == nil {
                ProgressView().frame(height: 50)
            } else {
                Button("Try again") {
                    Journey.log(.plusRetried)
                    Task { await loadPrices() }
                }
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
            }
            HStack(spacing: Space.l) {
                if shop.isOpen { link("Restore") { Task { await shop.restore() } } }
                link("Terms") { document = .terms }
                link("Privacy") { document = .privacy }
            }
        }
        .padding(.horizontal, Space.gutter)
        .padding(.top, Space.s)
        .disabled(shop.isWorking)
    }

    @ViewBuilder private func button(for offer: Offer) -> some View {
        Button { Task { await app.shop.subscribe(to: offer) } } label: {
            Text("\(current == .free ? "Subscribe" : "Change to Pro") for \(offer.price) \(offer.period?.words ?? "")")
                .font(.headline)
                .frame(maxWidth: .infinity)
        }
        .mainButton()
        .buttonBorderShape(.capsule)
        .controlSize(.extraLarge)
        .accessibilityIdentifier("subscribe")
        Text((current == .free ? "" : "It starts right away, and Apple pays back what’s left of Plus. ")
             + "Renews automatically. To stop it, cancel at least 24 hours before it renews. Open the Settings app, tap your name, then Subscriptions.")
            .font(.caption)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.headline).multilineTextAlignment(.center).padding(.vertical, Space.s)
    }

    private func link(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { Text(title).font(.footnote).frame(minWidth: 44, minHeight: 44).contentShape(.rect) }
    }
}

/// A plan with its price, and a circle that says whether it's the chosen one.
private struct PlanChoice: View {
    let plan: Plan
    let offer: Offer
    let detail: String
    let isCurrent, isChosen: Bool
    let action: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // Like PlaceRow: very large words need the whole width.
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.s))
                                                  : AnyLayout(HStackLayout(spacing: Space.m))
        Button(action: action) {
            layout {
                Image(systemName: isChosen ? "checkmark.circle.fill" : "circle")
                    .font(.title2)
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(isChosen ? .white : Color(.tertiaryLabel), Color.brandFill)
                VStack(alignment: .leading, spacing: 2) {
                    Text(plan.name).font(.headline).foregroundStyle(Color.primary)
                    Text(detail).font(.subheadline).foregroundStyle(Color.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if isCurrent {
                    Text("Your plan").font(.subheadline).foregroundStyle(Color.secondary)
                } else {
                    VStack(alignment: typeSize.isAccessibilitySize ? .leading : .trailing, spacing: 0) {
                        Text(offer.price).font(.headline).foregroundStyle(Color.primary)
                        Text(offer.period?.words ?? "").font(.caption).foregroundStyle(Color.secondary)
                    }
                    .fixedSize()
                }
            }
            .multilineTextAlignment(.leading)
            .card()
            .overlay {
                RoundedRectangle(cornerRadius: Radius.card, style: .continuous).strokeBorder(Color.brand, lineWidth: 2).opacity(isChosen ? 1 : 0)
            }
        }
        .buttonStyle(.pressable)
        .disabled(isCurrent)
        .accessibilityAddTraits(isChosen ? .isSelected : [])
    }
}

private extension Offer.Period {
    var words: String {
        switch self {
        case .day: "a day"
        case .week: "a week"
        case .month: "a month"
        case .year: "a year"
        }
    }
}
