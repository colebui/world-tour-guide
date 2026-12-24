import SwiftUI

/// Everything on in this city in the next seven days, one section per day.
struct EventsPage: View {
    @Environment(AppModel.self) private var app
    @State private var kind: EventKind?

    var body: some View {
        let all = app.heat.events
        let events = all.filter { kind == nil || $0.kind == kind }
        List {
            if all.isEmpty {
                ContentUnavailableView("Nothing found for this week", systemImage: "calendar",
                                       description: Text("Open a bar or a café and choose “Look it up” to check one place."))
                    .listRowBackground(Color.clear)
            } else {
                KindChips(kinds: EventKind.allCases.filter { kind in all.contains { $0.kind == kind } }, picked: $kind)
                ForEach(days(events), id: \.first?.date) { day in
                    Section(day[0].dayTitle()) {
                        ForEach(day) { event in
                            EventRow(event: event, context: .day)
                                .listRowInsets(.init(top: 0, leading: Space.l, bottom: 0, trailing: Space.l))
                        }
                    }
                }
                Text("Found by AI on venues' own pages and in local listings, so check with the venue before you go.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .listRowBackground(Color.clear)
            }
        }
        .navigationTitle("What's on")
        .navigationSubtitle(app.discover.cityName ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !events.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Show on map", systemImage: "map") { showOnMap(events) }
                }
            }
        }
        .refreshable { app.heat.refresh(force: true) }
        .accessibilityIdentifier("eventsPage")
    }

    /// The events are sorted already, so each day's are next to each other.
    private func days(_ events: [LocalEvent]) -> [[LocalEvent]] {
        events.reduce(into: []) { days, event in
            if days.last?.first?.date == event.date { days[days.count - 1].append(event) } else { days.append([event]) }
        }
    }

    private func showOnMap(_ events: [LocalEvent]) {
        var seen = Set<String>()
        app.map.show(events.map(\.place).filter { seen.insert($0.id).inserted }, named: kind?.label ?? "What's on")
        app.router.showMap()
    }
}

/// One chip for each kind there is. Hidden when there's nothing to choose.
private struct KindChips: View {
    let kinds: [EventKind]
    @Binding var picked: EventKind?

    var body: some View {
        if kinds.count > 1 {
            ScrollView(.horizontal) {
                HStack(spacing: Space.s) {
                    ForEach(kinds) { kind in
                        FilterChip(title: kind.label, symbol: kind.symbol, isOn: picked == kind, tint: kind.tint) {
                            withAnimation(.appMedium) { picked = picked == kind ? nil : kind }
                        }
                    }
                }
            }
            .scrollIndicators(.hidden)
            .scrollClipDisabled()
            .listRowBackground(Color.clear)
            .listRowInsets(.init())
        }
    }
}
