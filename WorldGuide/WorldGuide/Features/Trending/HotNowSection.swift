import SwiftUI

/// Discover: places getting a lot more attention than usual. Draws nothing when there are none.
struct HotNowSection: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let heat = app.heat
        if !heat.hot.isEmpty {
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
        } else if heat.isLooking, heat.events.isEmpty {
            LookingCard(city: app.discover.cityName).padding(.horizontal, Space.gutter)
        }
    }
}

/// The usual card, which already carries the flame, with the reason underneath.
private struct HotCard: View {
    let item: HotPlace
    @ScaledMetric(relativeTo: .headline) private var width: CGFloat = 236

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            PlaceCard(place: item.place)
            Text(item.reason)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.leading)
                .lineLimit(2, reservesSpace: true)   // cards further along must not be taller
                .padding(.horizontal, 2)
        }
        .frame(width: min(width, 320), alignment: .leading)
    }
}

/// While the backend looks an area up, which happens when nobody opened it for a few days.
private struct LookingCard: View {
    let city: String?

    var body: some View {
        HStack(spacing: Space.l) {
            ProgressView()
            VStack(alignment: .leading, spacing: 2) {
                Text("Looking around \(city ?? "here")").font(.headline)
                Text("Finding what's getting popular and what's on this week. This takes a minute or two.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
        .card()
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("looking")
    }
}
