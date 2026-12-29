import SwiftUI

/// Place page: what's on here, such as karaoke every Thursday. Bars, cafés and other places that may
/// have regular nights also get a button to look them up.
struct PlaceEventsView: View {
    let place: Place
    @Environment(AppModel.self) private var app
    @State private var showsAll = false
    /// Moves on when the last event ends, because then this may have to go.
    @State private var lastEnd = Date.now

    var body: some View {
        let events = app.heat.events(at: place.id)
        if !events.upcoming(at: max(lastEnd, .now)).isEmpty || (mayHaveEvents && app.heat.isAvailable) {
            VStack(alignment: .leading, spacing: Space.m) {
                SectionTitle(title: "What’s on")
                TimelineView(.everyMinute) { time in
                    let left = events.upcoming(at: time.date)
                    VStack(alignment: .leading, spacing: 0) {
                        if left.isEmpty { VenueSearch(place: place) } else { list(left.withoutRepeats(), at: time.date) }
                    }
                    .onChange(of: left.isEmpty) { lastEnd = time.date }
                    .onChange(of: time.date) {
                        if left.count < events.count { app.heat.check(place) }   // one is over, and may be on again next week
                    }
                }
            }
            .transition(.opacity)
            .sensoryFeedback(.success, trigger: app.heat.searches[place.id]) { before, now in before == .running && now == nil }
        }
    }

    /// The first few, because a jazz club can have thirty and the guide comes after them.
    private func list(_ events: [LocalEvent], at now: Date) -> some View {
        VStack(alignment: .leading, spacing: Space.s) {
            EventGroup(events: showsAll ? events : Array(events.prefix(4)), now: now, context: .place,
                       fill: Color(.secondarySystemBackground))
            if !showsAll, events.count > 4 {
                Button("Show all \(events.count)") {
                    Journey.log(.placeEventsExpanded)
                    withAnimation(.appMedium) { showsAll = true }
                }
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .font(.subheadline.weight(.semibold))
            }
        }
    }

    private var mayHaveEvents: Bool { [.drinks, .nightlife, .food, .coffee, .museum].contains(place.category) }
}

/// Asks the backend to look this one venue up, and says how that went.
private struct VenueSearch: View {
    let place: Place
    @Environment(AppModel.self) private var app

    var body: some View {
        let search = app.heat.searches[place.id]
        VStack(alignment: .leading, spacing: Space.m) {
            HStack(spacing: Space.m) {
                if search == .running { ProgressView() }
                VStack(alignment: .leading, spacing: 2) {
                    Text(title(search)).font(.headline)
                    Text(message(search)).font(.subheadline).foregroundStyle(.secondary)
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)
            if search == nil || search == .failed {
                Button(search == nil ? "Look it up" : "Try again", systemImage: "magnifyingglass") { app.heat.findEvents(at: place) }
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .font(.subheadline.weight(.semibold))
                    .accessibilityIdentifier("findEvents")
            } else if search == .outOfTokens {
                Button("See your tokens") { app.router.sheet = .tokens }
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .font(.subheadline.weight(.semibold))
            }
        }
        .padding(Space.l)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Radius.card, style: .continuous))
    }

    private func title(_ search: HeatStore.Search?) -> String {
        switch search {
        case nil: place.category == .museum ? "Exhibitions, talks, tours?" : "Karaoke, trivia, live music?"
        case .running: "Looking it up"
        case .nothingFound: "Nothing found"
        case .failed: "Couldn’t look it up"
        case .limitReached: "That’s all for today"
        case .outOfTokens: "Not enough tokens left"
        }
    }

    private func message(_ search: HeatStore.Search?) -> String {
        switch search {
        case nil: "AI can search the venue’s own pages and local listings for what’s on. That can take three minutes."
        case .running: "This can take three minutes. You can leave this page meanwhile."
        case .nothingFound: "Nothing regular and no upcoming events turned up for \(place.name)."
        case .failed: "Check your connection, or try again later."
        case .limitReached: "You can look up more places tomorrow."
        case .outOfTokens: "You can look it up once you have new ones."
        }
    }
}
