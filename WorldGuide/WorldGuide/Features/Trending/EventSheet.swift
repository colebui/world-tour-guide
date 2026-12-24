import EventKit
import EventKitUI
import SwiftUI

/// One event: when, where, and the things people do with it.
struct EventSheet: View {
    let event: LocalEvent
    @Environment(AppModel.self) private var app
    @State private var isAddingToCalendar = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Space.xl) {
                    header
                    facts
                    actions
                    source
                }
                .padding(.horizontal, Space.gutter)
                .padding(.bottom, Space.xl)
            }
            .background(Color.page)
            .accessibilityIdentifier("eventSheet")
            .toolbar { CloseButton() }
        }
        .presentationDetents([.medium, .large])
        .sheet(isPresented: $isAddingToCalendar) { CalendarEditor(event: event).ignoresSafeArea() }
    }

    private var header: some View {
        HStack(spacing: Space.l) {
            EventIcon(kind: event.kind, size: 60)
            VStack(alignment: .leading, spacing: 2) {
                Text(event.title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
                Text(event.isWeekly ? event.occurs() : event.kind.label).font(.subheadline).foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var facts: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            fact("clock.fill", title: when, detail: event.isInAnotherTimeZone ? "Local time at the venue" : nil)
            Divider().padding(.leading, 40)
            fact("mappin.circle.fill", title: event.place.name, detail: app.here.distanceText(to: event.place).map { "\($0) away" })
        }
        .card()
    }

    private func fact(_ symbol: String, title: String, detail: String?) -> some View {
        HStack(spacing: Space.m) {
            Image(systemName: symbol).font(.title3).foregroundStyle(Color.brand).frame(width: 28)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.body.weight(.medium))
                if let detail { Text(detail).font(.subheadline).foregroundStyle(.secondary) }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    /// "Tonight, 8 PM to 11 PM"
    private var when: String { "\(event.dayTitle()), \(event.hours() ?? "time not given")" }

    private var actions: some View {
        VStack(spacing: Space.m) {
            Button { isAddingToCalendar = true } label: {
                Label("Add to Calendar", systemImage: "calendar.badge.plus").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .buttonBorderShape(.capsule)
            .controlSize(.extraLarge)
            .font(.headline)
            .accessibilityIdentifier("addToCalendar")
            HStack(spacing: Space.s) {
                if !isOnItsPlacesPage {
                    Button { app.router.open(event.place) } label: { ActionTile(title: "Guide", symbol: "text.book.closed.fill") }
                    Button { app.router.open(event.place, action: .directions(.walk)) } label: {
                        ActionTile(title: "Directions", symbol: "arrow.triangle.turn.up.right.diamond.fill")
                    }
                }
                ShareLink(item: shareText) { ActionTile(title: "Share", symbol: "square.and.arrow.up") }
            }
            .buttonStyle(.pressable)
        }
    }

    private var source: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("Found by AI on the page below" + (event.checkedAt.map { ", last checked \($0.formatted(.relative(presentation: .named)))" } ?? "")
                 + ". Check with the venue before you go.")
                .font(.footnote)
                .foregroundStyle(.secondary)
            SourceLink(name: event.sourceName, url: event.sourceURL)
        }
    }

    /// The page under this sheet already has the guide and the directions.
    private var isOnItsPlacesPage: Bool {
        if case .place(let place, _)? = app.router.path(for: app.router.tab).last { place == event.place } else { false }
    }

    private var shareText: String {
        let time = event.hours().map { ", \($0)" } ?? ""
        let link = event.sourceURL.map { "\n\($0.absoluteString)" } ?? ""
        return "\(event.title) at \(event.place.name). \(event.occurs())\(time)\(link)"
    }
}

/// Apple's own "New Event" screen, filled in. It runs outside the app, so no calendar permission is
/// needed and we never see anyone's calendar.
private struct CalendarEditor: UIViewControllerRepresentable {
    let event: LocalEvent
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> EKEventEditViewController {
        let store = EKEventStore()
        let entry = EKEvent(eventStore: store)
        entry.title = event.title
        entry.location = event.place.name
        entry.url = event.sourceURL
        entry.timeZone = event.timeZone
        entry.isAllDay = event.startsAt == nil
        entry.startDate = event.startsAt ?? event.day
        entry.endDate = event.endsAt ?? (event.startsAt ?? event.day).addingTimeInterval(2 * 3_600)
        let editor = EKEventEditViewController()
        editor.eventStore = store
        editor.event = entry
        editor.editViewDelegate = context.coordinator
        return editor
    }

    func updateUIViewController(_ editor: EKEventEditViewController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator { dismiss() } }

    final class Coordinator: NSObject, EKEventEditViewDelegate {
        private let onDone: () -> Void
        init(onDone: @escaping () -> Void) { self.onDone = onDone }

        func eventEditViewController(_ controller: EKEventEditViewController, didCompleteWith action: EKEventEditViewAction) { onDone() }
    }
}
