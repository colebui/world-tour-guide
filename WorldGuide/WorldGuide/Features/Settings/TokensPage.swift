import SwiftUI

/// Settings: how many tokens are left, how to get more, what this month's went on, and what things take. Whoever has run
/// out gets here from the place that says so, too.
struct TokensPage: View {
    @Environment(AppModel.self) private var app
    @State private var showsPlans = false

    var body: some View {
        let tokens = app.tokens
        Form {
            if let balance = tokens.balance {
                Section { TokenMeter(balance: balance) } footer: { Text(explanation(of: balance)) }
                MoreTokens(balance: balance, showsPlans: $showsPlans)
                Section {
                    ForEach(TokenKind.allCases, id: \.self) { kind in
                        let price = balance.prices[kind].map { kind.price($0, isSubscribed: app.account.isSubscribed) }
                        row(kind.title, kind.symbol, kind.tint, detail: price, used: balance.uses[kind] ?? 0)
                    }
                    if balance.others > 0 {
                        row("Other", "ellipsis", .gray, detail: "Some things take more than usual", used: balance.others)
                    }
                } header: { Text("Used this month") } footer: {
                    Text("What’s there already takes none, such as the best-known places on the map, or a guide that someone opened before you.")
                }
            } else if tokens.hasFailed {
                ContentUnavailableView {
                    Label("Couldn’t load your tokens", systemImage: "exclamationmark.triangle")
                } description: {
                    Text("Check your connection and try again.")
                } actions: {
                    Button("Try again") {
                        Journey.log(.tokensRetried)
                        Task { await tokens.refresh() }
                    }
                    .mainButton()
                    .buttonBorderShape(.capsule)
                }
                .listRowBackground(Color.clear)
            } else {
                SkeletonText(lines: 6).listRowBackground(Color.clear)
            }
        }
        .navigationTitle("Tokens")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            app.shop.errorMessage = nil
            await tokens.refresh()
            await app.loadPrices()
        }
        .sheet(isPresented: $showsPlans) { PaywallView() }
        .sensoryFeedback(.success, trigger: tokens.isExpectingMore) { before, now in before && !now }
        .animation(.appMedium, value: tokens.balance)
        .accessibilityIdentifier("tokens")
    }

    private func explanation(of balance: TokenBalance) -> String {
        let extra = balance.extra > 0 ? "Extra ones don’t expire. They’re for when this month’s are gone." : ""
        let without = app.account.needsPlus ? "Without \(Plan.plus.name), they’re for finding places, not for guides."
            : "\(balance.left > 0 ? "If you run out before" : "Until then"), guides that are already written still open."
        return ["New ones come on \(balance.nextDay()).", extra, without].filter { !$0.isEmpty }.joined(separator: " ")
    }

    private func row(_ title: String, _ symbol: String, _ tint: Color, detail: String?, used: Int) -> some View {
        LabeledContent {
            Text(used, format: .number).monospacedDigit().accessibilityLabel("\(used) used")
        } label: {
            SettingLabel(title, symbol, tint, detail: detail)
        }
    }
}

/// A larger plan, and packs of tokens for people who have one. Without a plan, tokens alone don't open a guide once the free
/// days are over, so nobody should buy them by mistake.
private struct MoreTokens: View {
    let balance: TokenBalance
    @Binding var showsPlans: Bool
    @Environment(AppModel.self) private var app

    var body: some View {
        let shop = app.shop, current = app.account.plan
        let packs = current == .free ? [] : shop.offers(for: balance.packs)
        let next = current == .free ? .plus : shop.offers(for: balance.plans).map { Plan(product: $0.offer.id) }.first { $0 > current }
        if next != nil || !packs.isEmpty {
            Section {
                if let next {
                    Button {
                        Journey.log(.plusShown)
                        showsPlans = true
                    } label: {
                        HStack {
                            SettingLabel(next.name, "sparkles", .brandFill, detail: balance.tokens(with: next).map { "\($0) tokens a month" })
                            Spacer()
                            // Like the one iOS draws in rows that open a page. This one opens a sheet.
                            Image(systemName: "chevron.right")
                                .font(.body.weight(.semibold))
                                .imageScale(.small)
                                .foregroundStyle(Color(.tertiaryLabel))
                                .accessibilityHidden(true)
                        }
                    }
                    .accessibilityIdentifier("largerPlan")
                }
                ForEach(packs, id: \.offer.id) { offer, tokens in
                    Button { Task { await app.buyTokens(offer, tokens: tokens) } } label: {
                        LabeledContent {
                            Text(offer.price)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(Color.brand)
                                .padding(.horizontal, Space.m)
                                .padding(.vertical, 6)
                                .background(Color.brandTint, in: .capsule)
                        } label: {
                            SettingLabel("\(tokens.formatted()) extra tokens", "plus", .orange)
                        }
                    }
                }
                // Not before the last ones are there, or someone may think that it didn't work and pay twice.
                .disabled(shop.isWorking || app.tokens.isExpectingMore)
                if app.tokens.isExpectingMore {
                    HStack(spacing: Space.m) {
                        ProgressView()
                        Text("Your tokens are on their way. This usually takes less than a minute.").font(.subheadline)
                    }
                }
            } header: { Text("Get more") } footer: {
                if let error = shop.errorMessage { Text(error).foregroundStyle(.red) }
            }
        }
    }
}

/// The number that's left, over a bar like the one in iPhone Storage: a piece for each kind, in the color of its row.
private struct TokenMeter: View {
    let balance: TokenBalance

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(balance.left, format: .number).font(.brand(.largeTitle)).contentTransition(.numericText())
                Text("left").font(.headline).foregroundStyle(.secondary)
            }
            GeometryReader { space in
                let pieces = pieces
                let all = max(balance.limit, pieces.reduce(0) { $0 + $1.tokens })   // extra ones are in there too
                HStack(spacing: 2) {
                    ForEach(Array(pieces.enumerated()), id: \.offset) { _, piece in
                        piece.tint.frame(width: max(3, space.size.width * Double(piece.tokens) / Double(all)))
                    }
                    Color.fill
                }
                .frame(width: space.size.width, alignment: .leading)
                .clipShape(.capsule)
            }
            .frame(height: 8)
            .accessibilityHidden(true)
            Text(balance.extra > 0 ? "\(balance.leftThisMonth) of this month’s \(balance.limit), and \(balance.extra.formatted()) extra"
                                   : "\(balance.used) of \(balance.limit) used")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, Space.xs)
        .accessibilityElement(children: .combine)
    }

    private var pieces: [(tint: Color, tokens: Int)] {
        (TokenKind.allCases.map { ($0.tint, balance.uses[$0] ?? 0) } + [(.gray, balance.others)]).filter { $0.tokens > 0 }
    }
}

private extension TokenKind {
    var title: String {
        switch self {
        case .guide: "New guides"
        case .famousGuide: "Guides to famous places"
        case .venue: "Looking up what’s on"
        case .plan: "Trip planner"
        case .map: "Map and search"
        }
    }

    func price(_ tokens: Int, isSubscribed: Bool) -> String {
        switch self {
        case .guide, .famousGuide: "Up to \(tokens) each"
        case .venue: "\(tokens) for each place"
        case .plan: "\(tokens) for each reply"
        case .map: isSubscribed ? "Mostly free, or up to \(tokens) each" : "Up to \(tokens) each"
        }
    }

    var symbol: String {
        switch self {
        case .guide: "text.book.closed.fill"
        case .famousGuide: "star.fill"
        case .venue: "music.mic"
        case .plan: "sparkles"
        case .map: "map.fill"
        }
    }

    var tint: Color {
        switch self {
        case .guide: .blue
        case .famousGuide: .orange
        case .venue: .teal
        case .plan: .brandFill
        case .map: .green
        }
    }
}
