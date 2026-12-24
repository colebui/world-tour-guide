import SwiftUI

/// Discover: what's on in this city, like a bar's weekly karaoke. Draws nothing when there's nothing.
struct EventsSection: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let events = app.heat.events
        if !events.isEmpty {
            VStack(alignment: .leading, spacing: Space.m) {
                SectionTitle(title: "What's on") { app.router.push(.events) }
                    .accessibilityIdentifier("whatsOn")
                EventGroup(events: Array(events.prefix(4)))
            }
            .padding(.horizontal, Space.gutter)
        }
    }
}
