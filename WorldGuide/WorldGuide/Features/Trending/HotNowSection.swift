import SwiftUI

/// Discover: places getting a lot more attention than usual. Without any it draws nothing, except
/// while the backend is still looking.
struct HotNowSection: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let heat = app.heat
        if heat.hasNews || (heat.isLooking && heat.hot.isEmpty && heat.events.isEmpty) {
            LookingCard(city: app.discover.cityName).padding(.horizontal, Space.gutter)
        } else if !heat.hot.isEmpty {
            VStack(alignment: .leading, spacing: Space.m) {
                SectionTitle(title: "Hot right now") { app.router.push(.hotPlaces) }
                    .padding(.horizontal, Space.gutter)
                    .accessibilityIdentifier("hotNow")
                ScrollView(.horizontal) {
                    LazyHStack(alignment: .top, spacing: Space.m) {
                        ForEach(heat.hot) { item in
                            PlaceLink(place: item.place, group: "hot") { HotCard(item: item) }
                        }
                    }
                    .scrollTargetLayout()
                }
                .scrollIndicators(.hidden)
                .scrollTargetBehavior(.viewAligned)
                .contentMargins(.horizontal, Space.gutter, for: .scrollContent)
            }
        }
    }
}

/// The usual card, which already carries the flame, with the reason underneath.
private struct HotCard: View {
    let item: HotPlace
    @ScaledMetric(relativeTo: .headline) private var width: CGFloat = 236
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            PlaceCard(place: item.place)
            Text(item.reason)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.leading)
                .lineLimit(typeSize.isAccessibilitySize ? 4 : 2, reservesSpace: true)   // cards further along must not be taller
                .padding(.horizontal, 2)
        }
        .frame(width: min(width, 320), alignment: .leading)
    }
}

/// While the backend looks an area up, which it does when nobody opened it since yesterday. What it
/// finds waits behind this card, because by then someone may be using the rows below.
private struct LookingCard: View {
    let city: String?
    @Environment(AppModel.self) private var app

    var body: some View {
        if app.heat.hasNews {
            Button { app.heat.showNews() } label: {
                card(title: "See what's hot and what's on", message: "World Guide found places getting popular or things to do this week.") {
                    Image(systemName: "flame.fill").font(.title3).foregroundStyle(HeatLevel.hot.tint)
                }
            }
            .buttonStyle(.pressable)
            .accessibilityIdentifier("showNews")
        } else {
            card(title: "Looking around \(city ?? "this area")",
                 message: "Finding what's getting popular and what's on this week. This takes a minute or two.") { ProgressView() }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("looking")
        }
    }

    private func card(title: String, message: String, @ViewBuilder symbol: () -> some View) -> some View {
        HStack(spacing: Space.l) {
            symbol()
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline).foregroundStyle(.primary)
                Text(message).font(.subheadline).foregroundStyle(.secondary)
            }
            .multilineTextAlignment(.leading)
        }
        .card()
    }
}
