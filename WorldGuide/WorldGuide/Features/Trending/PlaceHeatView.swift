import SwiftUI

/// Place page: how hot this place is and why. Draws nothing for a place that isn't.
struct PlaceHeatView: View {
    let place: Place
    @Environment(AppModel.self) private var app
    @State private var isExplaining = false

    var body: some View {
        if let item = app.heat.hot(at: place.id) {
            VStack(alignment: .leading, spacing: Space.s) {
                HStack {
                    Label(item.level.label, systemImage: "flame.fill")
                        .font(.headline)
                        .foregroundStyle(item.level.tint)
                    Spacer()
                    Button { isExplaining = true } label: {
                        Image(systemName: "info.circle").frame(width: 44, height: 44).contentShape(.rect)
                    }
                    .accessibilityLabel("How this works")
                    .popover(isPresented: $isExplaining) { HeatExplanation() }
                }
                .padding(.trailing, -Space.m)
                HeatMeter(score: item.score)
                    .padding(.bottom, Space.xs)
                Text(item.reason).fixedSize(horizontal: false, vertical: true)
                if let readers = item.readers {
                    Text(readers).font(.subheadline).foregroundStyle(.secondary)
                }
                SourceLink(name: item.sourceName, url: item.sourceURL)
            }
            .padding(.horizontal, Space.l)
            .padding(.top, Space.xs)
            .padding(.bottom, Space.s)
            .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Radius.card, style: .continuous))
            .transition(.opacity)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("placeHeat")
        }
    }
}

/// From calm to on fire with a marker, like the UV index in Weather.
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
        .accessibilityElement()
        .accessibilityLabel("Heat")
        .accessibilityValue("\(Int(score.rounded())) out of 100")
    }
}

struct HeatExplanation: View {
    static let text = "World Guide counts how many people read about a sight on Wikipedia each day, and which publications wrote about a place in the last 45 days. A place is hot when that's far above normal for its city. Reviews and ratings aren't part of it."

    var body: some View {
        Text(Self.text)
            .font(.subheadline)
            .padding(Space.l)
            .frame(idealWidth: 300, maxWidth: 320)
            .fixedSize(horizontal: false, vertical: true)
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
