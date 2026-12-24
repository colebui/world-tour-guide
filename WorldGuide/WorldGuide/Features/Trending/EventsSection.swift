import SwiftUI

/// Discover: what's on in this city, like a bar's weekly karaoke. Draws nothing when there's nothing.
struct EventsSection: View {
    @Environment(AppModel.self) private var app
    /// Moves on when the last event ends, because then the heading has to go too.
    @State private var lastEnd = Date.now

    var body: some View {
        let events = app.heat.onDiscover.events
        if !events.upcoming(at: max(lastEnd, .now)).isEmpty {
            VStack(alignment: .leading, spacing: Space.m) {
                SectionTitle(title: "What's on") { app.router.push(.events) }
                    .accessibilityIdentifier("whatsOn")
                TimelineView(.everyMinute) { time in
                    let left = events.upcoming(at: time.date)
                    EventGroup(events: Array(left.withoutRepeats().prefix(4)), now: time.date)
                        .onChange(of: left.isEmpty) { lastEnd = time.date }
                        .onChange(of: time.date) { app.heat.askForMissingDays(of: events) }
                }
            }
            .padding(.horizontal, Space.gutter)
        }
    }
}
