import EventKit
import EventKitUI
import SwiftUI

/// One event: when, where, and the things people do with it.
struct EventSheet: View {
    let event: LocalEvent
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .title3) private var symbolWidth: CGFloat = 28
    @State private var isAddingToCalendar = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Space.xl) {
                    header
                    facts
                    actions
                }
                .padding(.horizontal, Space.gutter)
                .padding(.top, Space.s)   // the symbol doesn't touch the bar
                .padding(.bottom, Space.xl)
            }
            .background(Color.page)
            .accessibilityIdentifier("eventSheet")
            .toolbar { CloseButton() }
        }
        .presentationDetents([.fraction(0.7), .large])
        .presentationBackground(Color.page)
        .sheet(isPresented: $isAddingToCalendar) { CalendarEditor(event: event.current()).ignoresSafeArea() }
    }

    private var header: some View {
        HStack(spacing: Space.l) {
            EventIcon(kind: event.kind, size: 60)
            VStack(alignment: .leading, spacing: 2) {
                Text(event.title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
                Text(event.isWeekly || event.runsUntil != nil ? event.occurs() : event.kind.label).font(.subheadline).foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var facts: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            fact("clock.fill", detail: event.isInAnotherTimeZone() ? "Local time at the venue" : nil) {
                TimelineView(.everyMinute) { time in Text(event.current(at: time.date).when(now: time.date)) }
            }
            Divider().padding(.leading, symbolWidth + Space.m)
            fact("mappin.circle.fill", detail: app.here.distanceText(to: event.place).map { "\($0.replacing(" ", with: "\u{00A0}")) away" }) { Text(event.place.name) }
            Divider().padding(.leading, symbolWidth + Space.m)
            fact("sparkles", detail: "Found by AI\(checked). Ask the venue before you go.") {
                SourceLink(name: event.sourceName, url: event.sourceURL, font: .body.weight(.medium))
                    .padding(.vertical, typeSize.isAccessibilitySize ? 0 : -Space.s)   // taller than its words
            }
        }
        .card()
    }

    private func fact(_ symbol: String, detail: String?, @ViewBuilder title: () -> some View) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Space.m) {
            Image(systemName: symbol)
                .font(.title3)
                .foregroundStyle(Color.brand)
                .frame(width: symbolWidth)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                title().font(.body.weight(.medium))
                if let detail { Text(detail).font(.subheadline).foregroundStyle(.secondary) }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    /// ", last checked yesterday"
    private var checked: String {
        let style = Date.RelativeFormatStyle(allowedFields: [.day], presentation: .named)
        return event.checkedAt.map { ", last checked \($0.formatted(style))" } ?? ""
    }

    private var actions: some View {
        VStack(spacing: Space.m) {
            Button {
                Journey.log(.eventCalendarTapped)
                isAddingToCalendar = true
            } label: {
                Label("Add to Calendar", systemImage: "calendar.badge.plus").frame(maxWidth: .infinity)
            }
            .mainButton()
            .buttonBorderShape(.capsule)
            .controlSize(.extraLarge)
            .font(.headline)
            .accessibilityIdentifier("addToCalendar")
            ActionTiles {
                if !isOnItsPlacesPage {
                    Button { app.router.open(event.place) } label: { ActionTile(title: "Guide", symbol: "text.book.closed.fill", isOnGray: true) }
                    Button { app.router.open(event.place, action: .directions(.walk)) } label: {
                        ActionTile(title: "Directions", symbol: "arrow.triangle.turn.up.right.diamond.fill", isOnGray: true)
                    }
                }
                ShareLink(item: shareText) { ActionTile(title: "Share", symbol: "square.and.arrow.up", isOnGray: true) }
                    .onTap(log: .eventShared)
            }
        }
    }

    /// The page under this sheet already has the guide and the directions.
    private var isOnItsPlacesPage: Bool {
        if case .place(let place, _)? = app.router.path(for: app.router.tab).last { place == event.place } else { false }
    }

    private var shareText: String {
        "\(event.title) at \(event.place.name). \(event.current().summary())" + (event.sourceURL.map { "\n\($0.absoluteString)" } ?? "")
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
        entry.notes = "Found by AI in World Guide. Check with the venue before you go."
        let times = event.calendarTimes()
        entry.isAllDay = times.isAllDay
        entry.startDate = times.start
        entry.endDate = times.end
        if !times.isAllDay { entry.timeZone = event.timeZone }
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

        func eventEditViewController(_ controller: EKEventEditViewController, didCompleteWith action: EKEventEditViewAction) {
            if action == .saved { Journey.log(.eventCalendarSaved) }
            onDone()
        }
    }
}
