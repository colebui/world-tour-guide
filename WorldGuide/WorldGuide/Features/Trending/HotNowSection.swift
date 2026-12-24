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
                            PlaceLink(place: item.place, group: "hot") { PlaceCard(place: item.place, note: item.reason) }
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

/// While the backend looks an area up, which it does when nobody opened it since yesterday. What it
/// finds waits behind this card, because by then someone may be using the rows below.
private struct LookingCard: View {
    let city: String?
    @Environment(AppModel.self) private var app

    var body: some View {
        if app.heat.hasNews {
            Button { app.heat.showNews() } label: {
                card(title: news.title, message: news.message) {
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

    /// What a tap opens, and whether it's worth waiting for the rest.
    private var news: (title: String, message: String) {
        let heat = app.heat
        if heat.events.isEmpty {
            return ("See what's hot", "World Guide found places getting popular"
                + (heat.isLooking ? ", and is still looking for what's on." : " around \(city ?? "here")."))
        }
        if heat.hot.isEmpty {
            return ("See what's on", "World Guide found things to do this week"
                + (heat.isLooking ? ", and is still looking for what's hot." : " around \(city ?? "here")."))
        }
        return ("See what's hot and what's on", "World Guide found places getting popular and things to do this week.")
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
