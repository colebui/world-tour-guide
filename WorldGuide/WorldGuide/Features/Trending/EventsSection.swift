import SwiftUI

/// Discover: what's on in this city, like a bar's weekly karaoke. Draws nothing when there's nothing.
struct EventsSection: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if !app.heat.hasNews, !app.heat.events.upcoming(at: .now).isEmpty {
            VStack(alignment: .leading, spacing: Space.m) {
                SectionTitle(title: "What's on") { app.router.push(.events) }
                    .accessibilityIdentifier("whatsOn")
                TimelineView(.everyMinute) { time in
                    EventGroup(events: Array(app.heat.events.upcoming(at: time.date).withoutRepeats().prefix(4)), now: time.date)
                }
            }
            .padding(.horizontal, Space.gutter)
        }
    }
}
