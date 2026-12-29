import SwiftUI

/// Discover: places getting a lot more attention than usual. Without any it draws nothing, except
/// after the backend had to look, or would have had to for someone who has no tokens left.
struct HotNowSection: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let heat = app.heat
        if heat.hasCard {
            LookingCard(city: app.discover.cityName).padding(.horizontal, Space.gutter)
        } else if !heat.onDiscover.hot.isEmpty {
            VStack(alignment: .leading, spacing: Space.m) {
                SectionTitle(title: "Hot right now") { app.router.push(.hotPlaces) }
                    .padding(.horizontal, Space.gutter)
                    .accessibilityIdentifier("hotNow")
                ScrollView(.horizontal) {
                    LazyHStack(alignment: .top, spacing: Space.m) {
                        ForEach(heat.onDiscover.hot) { item in
                            PlaceLink(place: item.place, group: "hot") { PlaceCard(place: item.place, note: item.reason) }
                        }
                    }
                    .scrollTargetLayout()
                }
                .scrollIndicators(.hidden)
                .scrollTargetBehavior(.viewAligned)
                .contentMargins(.horizontal, Space.gutter, for: .scrollContent)
                .onChange(of: heat.onDiscover.hot.map(\.place), initial: true) { _, places in app.guides.prefetch(places) }
            }
        } else if heat.onDiscover.outOfTokens, heat.onDiscover.events.upcoming(at: .now).isEmpty {
            OutOfTokensCard(city: app.discover.cityName).padding(.horizontal, Space.gutter)
        }
    }
}

/// Instead of both lists, in an area that nobody opened lately, for someone without the tokens to have it looked up.
private struct OutOfTokensCard: View {
    let city: String?
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.s))
                                                  : AnyLayout(HStackLayout(spacing: Space.m))
        Button { app.router.sheet = .tokens } label: {
            layout {
                RowSymbol(name: "circle.hexagongrid.fill").foregroundStyle(.orange)
                VStack(alignment: .leading, spacing: 2) {
                    Text("You’ve used this month’s tokens").font(.headline).foregroundStyle(Color.primary)
                    Text("Nobody has looked up what’s hot and what’s on around \(city ?? "here") lately. You can again on \(TokenBalance.startsOver()).")
                        .font(.subheadline)
                        .foregroundStyle(Color.secondary)
                }
                .multilineTextAlignment(.leading)
            }
            .card()
        }
        .buttonStyle(.pressable)
        .accessibilityIdentifier("outOfTokens")
    }
}

/// While the backend looks an area up, which it does when nobody opened it since yesterday. What it
/// finds waits behind this card, because by then someone may be using the rows below. It stays when
/// nothing was found, for the same reason.
private struct LookingCard: View {
    let city: String?
    @Environment(AppModel.self) private var app
    @ScaledMetric(relativeTo: .title3) private var symbolWidth: CGFloat = 20

    private struct Words: Hashable { let title: String, message: String }

    var body: some View {
        let heat = app.heat
        let words = words(hot: !heat.hot.isEmpty, events: !heat.events.isEmpty, isLooking: heat.isLooking)
        if heat.hasNews {
            Button {
                Journey.log(.discoverNewsOpened)
                heat.showNews()
            } label: {
                card(words) { Image(systemName: "flame.fill").foregroundStyle(HeatLevel.hot.tint) }
            }
            .buttonStyle(.pressable)
            .accessibilityIdentifier("showNews")
        } else {
            card(words) {
                if heat.isLooking { ProgressView() } else { Image(systemName: "flame").foregroundStyle(.secondary) }
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("looking")
        }
    }

    /// What a tap opens, and whether it's worth waiting for the rest.
    private func words(hot: Bool, events: Bool, isLooking: Bool) -> Words {
        let city = city ?? "here"
        return switch (hot, events) {
        case (true, true):
            Words(title: "See what’s hot and what’s on", message: "World Guide found places getting popular and things to do this week.")
        case (true, false):
            Words(title: "See what’s hot", message: "World Guide found places getting popular"
                + (isLooking ? ", and is still looking for what’s on." : " around \(city)."))
        case (false, true):
            Words(title: "See what’s on", message: "World Guide found things to do this week"
                + (isLooking ? ", and is still looking for what’s hot." : " around \(city)."))
        case (false, false) where isLooking:
            Words(title: "Looking around \(city)",
                  message: "Finding what’s getting popular and what’s on this week. This takes a few minutes.")
        case (false, false):
            // It may not have looked at all: no connection, or no money left for searches today.
            Words(title: "Nothing found around \(city) yet",
                  message: "World Guide hasn’t found places getting popular or things to do this week. Check back later.")
        }
    }

    private func card(_ words: Words, @ViewBuilder symbol: () -> some View) -> some View {
        HStack(spacing: Space.l) {
            symbol().font(.title3).frame(width: symbolWidth)
            // As high as the longest text it can have, or the rows below would move with every new one.
            ZStack(alignment: .leading) {
                ForEach(allWords, id: \.self) { text($0) }.hidden().accessibilityHidden(true)
                text(words)
            }
        }
        .card()
    }

    private var allWords: [Words] {
        let either = [true, false]
        return Array(Set(either.flatMap { hot in either.flatMap { events in either.map { words(hot: hot, events: events, isLooking: $0) } } }))
    }

    private func text(_ words: Words) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(words.title).font(.headline).foregroundStyle(.primary)
            Text(words.message).font(.subheadline).foregroundStyle(.secondary)
        }
        .multilineTextAlignment(.leading)
    }
}
