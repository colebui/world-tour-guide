import SwiftUI

/// Place page: what's on here, such as karaoke every Thursday. Bars, cafés and other places that may
/// have regular nights also get a button to look them up.
struct PlaceEventsView: View {
    let place: Place
    @Environment(AppModel.self) private var app

    var body: some View {
        let events = app.heat.events(at: place.id)
        if !events.isEmpty || (mayHaveEvents && app.heat.isAvailable) {
            VStack(alignment: .leading, spacing: Space.m) {
                SectionTitle(title: "What's on")
                if events.isEmpty {
                    VenueSearch(place: place)
                } else {
                    EventGroup(events: events, context: .place, fill: Color(.secondarySystemBackground))
                }
            }
            .transition(.opacity)
            .sensoryFeedback(.success, trigger: app.heat.searches[place.id]) { before, now in before == .running && now == nil }
        }
    }

    private var mayHaveEvents: Bool {
        [.drinks, .nightlife, .food, .coffee, .museum, .shopping].contains(place.category)
    }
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
            }
        }
        .padding(Space.l)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Radius.card, style: .continuous))
    }

    private func title(_ search: HeatStore.Search?) -> String {
        switch search {
        case nil: "Karaoke, trivia, live music?"
        case .running: "Looking it up"
        case .nothingFound: "Nothing found"
        case .failed: "Couldn't look it up"
        case .limitReached: "That's all for today"
        }
    }

    private func message(_ search: HeatStore.Search?) -> String {
        switch search {
        case nil: "World Guide can read the venue's own pages for regular nights. It takes about a minute."
        case .running: "Reading the venue's pages. This can take a minute and a half, and it goes on if you leave this page."
        case .nothingFound: "No regular nights or upcoming events turned up for \(place.name)."
        case .failed: "Something went wrong on our side, or you're offline."
        case .limitReached: "You can look up more places tomorrow."
        }
    }
}
