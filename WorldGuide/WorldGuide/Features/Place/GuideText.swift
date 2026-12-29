import SwiftUI

/// The guide itself. Shows each part as soon as it arrives and grey lines for what's still coming.
struct GuideText: View {
    let guide: Guide
    @Environment(AppModel.self) private var app

    var body: some View {
        let text = guide.text
        VStack(alignment: .leading, spacing: Space.xl) {
            if let failure = guide.phase.failure { failed(failure) }
            if let summary = text?.summary {
                Text(summary).font(.title3).fontWeight(.medium).lineSpacing(3).textSelection(.enabled)
                    .onAppear { Perf.finish(.tapToFirstWords, for: guide.id) }
            } else if guide.isBusy {
                SkeletonText(lines: 2, height: 17)
            }
            if let intro = text?.tourGuideIntro {
                GuideSection("About") { ExpandableText(intro, lines: 8, startsOpen: true) }
            } else if guide.isBusy {
                SkeletonText(lines: 5)
            }
            if let facts = text?.funFacts, !facts.isEmpty {
                GuideSection("Fun facts") { FactCards(facts: facts, symbol: "lightbulb.max.fill", color: .yellow) }
            }
            if let popCulture = text?.popCulture, !popCulture.isEmpty {
                GuideSection("Pop culture") {
                    FactCards(facts: popCulture, symbol: "popcorn.fill", color: .pink, sources: text?.popCultureSources ?? [])
                }
            }
            if let history = text?.history {
                GuideSection("History") { ExpandableText(history) }
            }
            if let stories = text?.stories?.filter({ $0.second != nil }), !stories.isEmpty {
                GuideSection("Stories") { pairs(stories) }
            }
            if let significance = text?.significance {
                GuideSection("Why it matters") { ExpandableText(significance) }
            }
            if let details = text?.details?.filter({ $0.second != nil }), !details.isEmpty {
                GuideSection("Look closer") { pairs(details) }
            }
            if let tips = text?.visitingTips, !tips.isEmpty {
                GuideSection("Tips for visiting") { TipList(tips: tips) }
            }
            if guide.phase == .writing {
                HStack(spacing: Space.s) {
                    ProgressView().controlSize(.small)
                    Text("Writing the rest of the guide").font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
        .animation(.appMedium, value: guide.phase)
        .onChange(of: guide.phase == .ready, initial: true) { _, isReady in
            guard isReady else { return }
            Perf.finish(.tapToGuide, for: guide.id)
            Journey.log(.placeGuideShown)
        }
    }

    private func pairs(_ items: [PartialPlaceContent.PartialPair]) -> some View {
        VStack(alignment: .leading, spacing: Space.l) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                VStack(alignment: .leading, spacing: 4) {
                    if let title = item.first { Text(title).font(.headline) }
                    if let body = item.second { ExpandableText(body, lines: 5) }
                }
            }
        }
    }

    private func failed(_ failure: GuideFailure) -> some View {
        VStack(alignment: .leading, spacing: Space.m) {
            Label(failure.title, systemImage: failure == .freeDaysUsed ? "sparkles" : "exclamationmark.triangle.fill")
                .font(.headline)
            if failure == .freeDaysUsed, app.isPlanOnItsWay {
                HStack(spacing: Space.s) {
                    ProgressView()
                    Text("\(app.shop.plan.name) is turning on. This usually takes less than a minute.").font(.subheadline)
                }
            } else {
                Text(failure.message).font(.subheadline).foregroundStyle(.secondary)
                Group {
                    if failure == .freeDaysUsed, app.account.needsPlus {
                        Button("See World Guide Plus") { app.router.sheet = .paywall }
                    } else if failure == .limited(.monthly) {
                        Button("See your tokens") { app.router.sheet = .tokens }
                    } else if failure != .placeIsGone {
                        Button("Try again") {
                            Journey.log(.placeRetried)
                            app.guides.load(guide.place)
                        }
                    }
                }
                .mainButton()
                .buttonBorderShape(.capsule)
            }
        }
        .padding(Space.l)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Radius.card, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("guideFailed")
    }
}

private struct GuideSection<Content: View>: View {
    let title: String
    let content: Content

    init(_ title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            SectionTitle(title: title)
            content
        }
        .transition(.opacity)
    }
}

/// A few lines with "More", like descriptions in the App Store. The button only appears when
/// there's something hidden.
struct ExpandableText: View {
    let text: String
    let lines: Int
    @State private var isOpen: Bool
    @State private var fullHeight: CGFloat = 0
    @State private var shownHeight: CGFloat = 0

    init(_ text: String, lines: Int = 6, startsOpen: Bool = false) {
        self.text = text
        self.lines = lines
        _isOpen = State(initialValue: startsOpen)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(text)
                .lineSpacing(4)
                .lineLimit(isOpen ? nil : lines)
                .textSelection(.enabled)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { shownHeight = $0 }
                .background(alignment: .top) {
                    // The same text at full length, unseen, to learn whether anything is cut off.
                    Text(text)
                        .lineSpacing(4)
                        .fixedSize(horizontal: false, vertical: true)
                        .hidden()
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { fullHeight = $0 }
                }
            if !isOpen, fullHeight > shownHeight + 1 {
                Button {
                    Journey.log(.placeMoreTapped)
                    withAnimation(.appMedium) { isOpen = true }
                } label: {
                    Text("More")
                        .font(.subheadline.weight(.semibold))
                        .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                        .contentShape(.rect)
                }
                .accessibilityLabel("Show more")
            }
        }
    }
}

private struct FactCards: View {
    let facts: [String]
    let symbol: String
    let color: Color
    /// The web page behind each fact, for those that come from one.
    var sources: [String?] = []
    @ScaledMetric(relativeTo: .body) private var width: CGFloat = 260

    var body: some View {
        ScrollView(.horizontal) {
            HStack(alignment: .top, spacing: Space.m) {
                ForEach(Array(facts.enumerated()), id: \.offset) { index, fact in
                    VStack(alignment: .leading, spacing: Space.s) {
                        Image(systemName: symbol).font(.title3).foregroundStyle(color)
                        Text(fact).font(.callout).lineSpacing(2)
                        Spacer(minLength: 0)
                        if sources.indices.contains(index), let page = URL(webAddress: sources[index]) {
                            SourceLink(name: page.siteName, url: page).padding(.vertical, -Space.s)
                        }
                    }
                    .padding(Space.l)
                    .frame(width: min(width, 340), alignment: .topLeading)
                    .frame(maxHeight: .infinity, alignment: .topLeading)
                    .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Radius.card, style: .continuous))
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .scrollTargetLayout()
        }
        .scrollIndicators(.hidden)
        .scrollClipDisabled()   // on an iPad the page is wider than its words, and cards would end in the middle of nowhere
        .scrollTargetBehavior(.viewAligned)
        .contentMargins(.horizontal, Space.gutter, for: .scrollContent)
        .padding(.horizontal, -Space.gutter)
    }
}

private struct TipList: View {
    let tips: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            ForEach(Array(tips.enumerated()), id: \.offset) { _, tip in
                HStack(alignment: .firstTextBaseline, spacing: Space.m) {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                    Text(tip).lineSpacing(3)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }
}
