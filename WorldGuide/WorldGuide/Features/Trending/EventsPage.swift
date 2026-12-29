import SwiftUI

/// Everything on in this city in the next seven days, one section per day.
struct EventsPage: View {
    @Environment(AppModel.self) private var app
    @State private var kind: EventKind?

    var body: some View {
        TimelineView(.everyMinute) { time in list(at: time.date) }
        .navigationTitle("What’s on")
        .subtitle(app.discover.cityName ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !app.heat.eventsOnPage.isEmpty {
                ToolbarItem(placement: .topBarTrailing) { Button("Show on map", systemImage: "map", action: showOnMap) }
            }
        }
        .accessibilityIdentifier("eventsPage")
    }

    private func list(at now: Date) -> some View {
        let events = app.heat.eventsOnPage.upcoming(at: now)
        let kinds = EventKind.allCases.filter { kind in events.contains { $0.kind == kind } }
        return List {
            if events.isEmpty {
                ContentUnavailableView("Nothing found for this week", systemImage: "calendar",
                                       description: Text("Open a bar or a café and choose “Look it up” to check one place."))
                    .listRowBackground(Color.clear)
            } else {
                ForEach(picked(from: events).days(at: now)) { day in
                    Section(day.title) {
                        ForEach(day.events) { event in
                            EventRow(event: event, now: now, context: .day).listRowInsets(.vertical, 0)
                        }
                    }
                }
                Text("Found by AI on venues’ own pages and in local listings, so check with the venue before you go.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .listRowBackground(Color.clear)
            }
        }
        // On the list only. The row of chips scrolls too, and would get its own refresh control, which
        // pushes the chips down over the first event.
        .refreshable {
            Journey.log(.discoverRefreshed)
            await app.heat.reload()
        }
        .safeAreaBar(edge: .top) {
            if kinds.count > 1 { KindChips(kinds: kinds, picked: $kind) }
        }
    }

    /// Those of the picked kind. All of them once that kind has none left, or the page would stay empty.
    private func picked(from events: [LocalEvent]) -> [LocalEvent] {
        let picked = events.filter { $0.kind == kind }
        return picked.isEmpty ? events : picked
    }

    private func showOnMap() {
        Journey.log(.discoverMapTapped)
        let events = picked(from: app.heat.eventsOnPage.upcoming(at: .now))
        let title = events.first?.kind == kind ? kind?.filterLabel : nil
        var seen = Set<String>()
        app.map.show(events.map(\.place).filter { seen.insert($0.id).inserted }, named: title ?? "What’s on")
        app.router.showMap()
    }
}

/// One chip for each kind there is. They stay at the top while the days scroll.
private struct KindChips: View {
    let kinds: [EventKind]
    @Binding var picked: EventKind?

    var body: some View {
        ScrollView(.horizontal) {
            GlassEffectContainer(spacing: Space.s) {
                HStack(spacing: Space.s) {
                    ForEach(kinds) { kind in
                        FilterChip(title: kind.filterLabel, symbol: kind.symbol, isOn: picked == kind, fill: kind.fill, onGlass: true) {
                            Journey.log(.eventKindPicked, kind)
                            withAnimation(.appMedium) { picked = picked == kind ? nil : kind }
                        }
                    }
                }
            }
        }
        .scrollIndicators(.hidden)
        .contentMargins(.horizontal, Space.gutter, for: .scrollContent)
        .scrollClipDisabled()
    }
}
