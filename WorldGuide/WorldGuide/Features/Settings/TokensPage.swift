import SwiftUI

/// Settings: how many of this month's tokens are left, what the others went on, and what things take. Whoever has run
/// out gets here from the place that says so, too.
struct TokensPage: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let tokens = app.tokens
        Form {
            if let balance = tokens.balance {
                Section { TokenMeter(balance: balance) } footer: {
                    Text("New ones come on \(TokenBalance.startsOver()). \(balance.left > 0 ? "If you run out before" : "Until then"), guides that are already written still open.")
                }
                Section {
                    ForEach(TokenKind.allCases, id: \.self) { kind in
                        row(kind.title, kind.symbol, kind.tint, detail: balance.prices[kind].map(kind.price), used: balance.uses[kind] ?? 0)
                    }
                    if balance.others > 0 {
                        row("Other", "ellipsis", .gray, detail: "Some things take more than usual", used: balance.others)
                    }
                } header: { Text("Used this month") } footer: {
                    Text("What’s there already takes none, such as a guide that someone opened before you.")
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
        .task { await tokens.refresh() }
        .accessibilityIdentifier("tokens")
    }

    private func row(_ title: String, _ symbol: String, _ tint: Color, detail: String?, used: Int) -> some View {
        LabeledContent {
            Text(used, format: .number).monospacedDigit().accessibilityLabel("\(used) used")
        } label: {
            SettingLabel(title, symbol, tint, detail: detail)
        }
    }
}

/// The number that's left, over a bar like the one in iPhone Storage: a piece for each kind, in the color of its row.
private struct TokenMeter: View {
    let balance: TokenBalance

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(balance.left, format: .number).font(.brand(.largeTitle))
                Text("left").font(.headline).foregroundStyle(.secondary)
            }
            GeometryReader { space in
                HStack(spacing: 2) {
                    ForEach(Array(pieces.enumerated()), id: \.offset) { _, piece in
                        piece.tint.frame(width: max(3, space.size.width * Double(piece.tokens) / Double(max(balance.limit, balance.used))))
                    }
                    Color.fill
                }
                .frame(width: space.size.width, alignment: .leading)
                .clipShape(.capsule)
            }
            .frame(height: 8)
            .accessibilityHidden(true)
            Text("\(balance.used) of \(balance.limit) used").font(.subheadline).foregroundStyle(.secondary)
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
        case .area: "Hot places and events"
        case .venue: "Looking up what’s on"
        case .plan: "Trip planner"
        case .map: "Map and search"
        }
    }

    func price(_ tokens: Int) -> String {
        switch self {
        case .guide, .famousGuide: "Up to \(tokens) each"
        case .area: "Up to \(tokens) for a new area"
        case .venue: "\(tokens) for each place"
        case .plan: "\(tokens) for each reply"
        case .map: "Mostly free, or up to \(tokens) each"
        }
    }

    var symbol: String {
        switch self {
        case .guide: "text.book.closed.fill"
        case .famousGuide: "star.fill"
        case .area: "flame.fill"
        case .venue: "music.mic"
        case .plan: "sparkles"
        case .map: "map.fill"
        }
    }

    var tint: Color {
        switch self {
        case .guide: .blue
        case .famousGuide: .orange
        case .area: .pink
        case .venue: .teal
        case .plan: .brandFill
        case .map: .green
        }
    }
}
