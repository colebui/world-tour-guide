import SwiftUI

/// An event's symbol on its color.
struct EventIcon: View {
    let kind: EventKind
    var size: CGFloat = 40

    var body: some View {
        Image(systemName: kind.symbol)
            .font(.system(size: size * 0.44, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(kind.tint.gradient, in: .rect(cornerRadius: size * 0.27, style: .continuous))
            .accessibilityHidden(true)
    }
}

/// One event: what, where and when. Tapping it opens the event.
struct EventRow: View {
    enum Context {
        /// Any day, any place.
        case list
        /// Under a heading with the day.
        case day
        /// On the page of its place.
        case place
    }

    let event: LocalEvent
    /// From a `TimelineView`, or "Tomorrow" would still be there the next day.
    let now: Date
    var context = Context.list
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let isLarge = typeSize.isAccessibilitySize
        let layout = isLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.s)) : AnyLayout(HStackLayout(spacing: Space.m))
        Button { app.router.sheet = .event(event) } label: {
            layout {
                EventIcon(kind: event.kind)
                VStack(alignment: .leading, spacing: 2) {
                    Text(event.title).font(.body.weight(.medium)).foregroundStyle(.primary).lineLimit(2)
                    Text(detail).font(.subheadline).foregroundStyle(.secondary)   // no limit, because the days come last
                }
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: isLarge ? .leading : .trailing, spacing: 2) {
                    if let day { Text(day).font(.subheadline.weight(.semibold)).foregroundStyle(.primary) }
                    if let time = event.timeLabel(now: now) { Text(time).font(.subheadline).foregroundStyle(.secondary) }
                }
                .fixedSize()
            }
            .padding(.vertical, Space.m)
            .contentShape(.rect)
        }
        .buttonStyle(.pressable)
        .accessibilityHint("Shows the event")
    }

    private var detail: String {
        if context == .place { return event.occurs() }
        guard event.isWeekly || event.runsUntil != nil else { return event.place.name }
        return "\(event.place.name)\u{00A0}· \(event.isWeekly && event.weekdays.count < 2 ? "Weekly" : event.occurs())"
    }

    /// Left out where the heading or the line below the title says it already.
    private var day: String? {
        switch context {
        case .list: event.dayLabel(now: now)
        case .day: event.isOn(at: now) ? event.dayLabel(now: now) : nil
        case .place: event.isSoon(now: now) || event.isPaused(now: now) || event.runsUntil != nil ? event.dayLabel(now: now) : nil
        }
    }
}

/// Events under each other on one card, like a group in Settings.
struct EventGroup: View {
    let events: [LocalEvent]
    let now: Date
    var context = EventRow.Context.list
    var fill = Color.surface
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(spacing: 0) {
            ForEach(events) { event in
                if event.id != events.first?.id {
                    Divider().padding(.leading, typeSize.isAccessibilitySize ? Space.l : Space.l + 40 + Space.m).padding(.trailing, Space.l)
                }
                EventRow(event: event, now: now, context: context).padding(.horizontal, Space.l)
            }
        }
        .background(fill, in: .rect(cornerRadius: Radius.card, style: .continuous))
    }
}
