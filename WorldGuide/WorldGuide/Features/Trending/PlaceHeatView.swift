import SwiftUI

/// Place page: how hot this place is and why. Draws nothing for a place that isn't.
struct PlaceHeatView: View {
    let place: Place
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var isExplaining = false

    var body: some View {
        if let item = app.heat.hot(at: place.id) {
            // What can be tapped is 44 points high, more than its words need. That's part of the
            // margins, until the words are that high themselves.
            let isLarge = typeSize.isAccessibilitySize
            let source = isLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 4))
            VStack(alignment: .leading, spacing: Space.s) {
                HStack {
                    Label(item.level.label, systemImage: "flame.fill")
                        .font(.headline)
                        .foregroundStyle(item.level.tint)
                        .accessibilityElement(children: .combine)
                        .accessibilityValue("\(Int(item.score.rounded())) out of 100")
                    Spacer()
                    Button {
                        Journey.log(.placeHeatExplained)
                        isExplaining = true
                    } label: {
                        Image(systemName: "info.circle").frame(width: 44, height: 44).contentShape(.rect)
                    }
                    .accessibilityLabel("How this works")
                    .popover(isPresented: $isExplaining) { HeatExplanation() }
                }
                .padding(.trailing, isLarge ? 0 : -Space.m)
                HeatMeter(score: item.score)
                    .padding(.bottom, Space.xs)
                Text(item.reason).fixedSize(horizontal: false, vertical: true)
                if let readers = item.readers {
                    Text(readers).font(.subheadline).foregroundStyle(.secondary)
                }
                source {
                    if item.isFoundByAI { Text("Found by AI on").font(.footnote).foregroundStyle(.secondary) }
                    SourceLink(name: item.sourceName, url: item.sourceURL)
                }
                .padding(.top, isLarge ? 0 : -Space.m)
            }
            .padding(.horizontal, Space.l)
            .padding(.top, isLarge ? Space.m : Space.xs)
            .padding(.bottom, isLarge ? Space.m : 0)
            .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Radius.card, style: .continuous))
            .transition(.opacity)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("placeHeat")
        }
    }
}

/// From calm to red hot with a marker, like the UV index in Weather. VoiceOver reads the score with
/// the word above it instead.
struct HeatMeter: View {
    let score: Double
    private static let height: CGFloat = 8
    private static let marker: CGFloat = 16

    var body: some View {
        GeometryReader { space in
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(LinearGradient(colors: [Color(.systemGray4), .yellow, .orange, .red], startPoint: .leading, endPoint: .trailing))
                    .frame(height: Self.height)
                Circle()
                    .fill(.white)
                    .overlay { Circle().strokeBorder(.black.opacity(0.18), lineWidth: 1) }
                    .frame(width: Self.marker, height: Self.marker)
                    .offset(x: (space.size.width - Self.marker) * min(max(score / 100, 0), 1))
            }
            .frame(height: Self.marker)
        }
        .frame(height: Self.marker)
        .accessibilityHidden(true)
    }
}

struct HeatExplanation: View {
    static let text = "AI searches the web for recent articles about places and sums up why they get attention, so it can be wrong. World Guide also checks if more people than usual read about a sight on Wikipedia. Star ratings and reviews aren’t part of it."

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let width: CGFloat = typeSize.isAccessibilitySize ? 345 : 300
        ScrollView {   // very large text is taller than the screen
            Text(Self.text)
                .font(.subheadline)
                .padding(Space.l)
                .frame(idealWidth: width, maxWidth: width)   // iOS may give it a little less, and the margins stay
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollIndicatorsFlash(onAppear: true)   // or nobody knows that there's more
        .presentationCompactAdaptation(.popover)
    }
}

private extension HotPlace {
    /// "85% more readers on Wikipedia this week", unless the reason already gives the number.
    var readers: String? {
        let week = weekPercent ?? 0, month = monthPercent ?? 0
        let (percent, period) = week >= month ? (Int(week.rounded()), "week") : (Int(month.rounded()), "month")
        guard percent >= 25, !reason.contains("\(percent)%") else { return nil }
        return "\(percent)% more readers on Wikipedia this \(period)"
    }
}
