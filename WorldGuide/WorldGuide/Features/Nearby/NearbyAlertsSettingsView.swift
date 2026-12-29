import SwiftUI

/// Walk mode's screen: the switch, what to hear about, how often, and what it said before. Shown
/// from Settings, at the end of first-run setup, and as a sheet from the map.
struct NearbyAlertsSettingsView: View {
    private let walk = WalkMode.shared

    var body: some View {
        Form {
            Intro()
            SwitchSection()
            if let problem = walk.problem { Section { ProblemRows(problem: problem) } }
            SourcesSection()
            HowCloseSection()
            HowManySection()
            WhenSection()
            HistorySection()
            ExampleSection()
        }
        .navigationTitle("Walk mode")
        .navigationBarTitleDisplayMode(.inline)
        .animation(.appMedium, value: walk.isOn)
        .animation(.appMedium, value: walk.problem)
        .animation(.appMedium, value: walk.settings)
        .accessibilityIdentifier("walkMode")
    }
}

// MARK: - On and off

/// The feature's icon and one sentence, like the top of a page in the Settings app.
private struct Intro: View {
    var body: some View {
        Section {
            VStack(spacing: Space.m) {
                Image(systemName: "figure.walk.motion")
                    .font(.system(size: 34, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 72, height: 72)
                    .background(Color.green.gradient, in: .rect(cornerRadius: 17, style: .continuous))
                    .accessibilityHidden(true)
                Text("Walk past somewhere good and your iPhone tells you, even from your pocket.")
                    .font(.headline)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity)
        }
        .listRowBackground(Color.clear)
        .listRowInsets(.init(top: 0, leading: Space.l, bottom: 0, trailing: Space.l))
    }
}

private struct SwitchSection: View {
    private let walk = WalkMode.shared
    /// Keeps the switch on while iOS asks for permission.
    @State private var isStarting = false

    var body: some View {
        Section {
            Toggle("Walk mode", isOn: isOn)
                .font(.headline)
                .accessibilityIdentifier("walkSwitch")
            if walk.isOn {
                if walk.problem == nil || walk.status != .weakSignal {   // the rows below say why
                    Label(walk.status.title, systemImage: walk.status.symbol)
                        .contentTransition(.symbolEffect(.replace))
                        .accessibilityIdentifier("walkStatus")
                }
                if case .paused = walk.status {
                    Button("Resume now") { walk.resume() }
                } else {
                    Button("Pause for an hour") { walk.pause() }
                }
            }
        } footer: {
            Text(footer)
        }
    }

    private var isOn: Binding<Bool> {
        Binding {
            walk.isOn || isStarting
        } set: { wanted in
            guard wanted else { return walk.turnOff() }
            isStarting = true
            Task {
                await walk.turnOn()
                isStarting = false
            }
        }
    }

    private var footer: String {
        guard walk.isOn else { return "iOS shows a location arrow the whole time it’s on. It never asks for “Always” access." }
        let end = walk.endsAt.map { "On until \($0.formatted(date: .omitted, time: .shortened))." } ?? "On until you turn it off."
        switch walk.alertsToday {
        case 0: return end
        case 1: return end + " 1 alert today."
        default: return end + " \(walk.alertsToday) alerts today."
        }
    }
}

/// What only the person can fix, and the way there. Two rows of a section.
private struct ProblemRows: View {
    let problem: WalkMode.Problem
    @Environment(\.openURL) private var openURL

    var body: some View {
        HStack(alignment: .top, spacing: Space.m) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline)
                Text(message).font(.subheadline).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
        Button("Open Settings") {
            Journey.log(.walkSettingsOpened)
            if let url = URL(string: page) { openURL(url) }
        }
    }

    private var title: String {
        switch problem {
        case .notificationsOff: "Notifications are off"
        case .locationOff: "Location is off"
        case .locationApproximate: "Precise Location is off"
        }
    }

    private var message: String {
        switch problem {
        case .notificationsOff: "Allow them, or Walk mode has no way to tell you anything."
        case .locationOff: "Choose “While Using the App”. If that’s chosen already, turn on Location Services under Privacy & Security."
        case .locationApproximate: "Without it, World Guide only knows roughly which part of town you’re in."
        }
    }

    private var page: String {
        problem == .notificationsOff ? UIApplication.openNotificationSettingsURLString : UIApplication.openSettingsURLString
    }
}

// MARK: - Choices

private struct SourcesSection: View {
    @Bindable private var walk = WalkMode.shared

    var body: some View {
        Section {
            Toggle(isOn: $walk.settings.favorites) { SettingLabel("Places you saved", "heart.fill", .pink) }
            Toggle(isOn: $walk.settings.popular) { SettingLabel("Popular places", "star.fill", .yellow) }
            if walk.settings.popular {
                NavigationLink { KindsPage().onOpen(log: .walkKindsOpened) } label: { SettingLabel("Kinds of places", "square.grid.2x2.fill", .blue, detail: kinds) }
            }
            Toggle(isOn: $walk.settings.hot) { SettingLabel("Trending places", "flame.fill", .orange) }
            Toggle(isOn: $walk.settings.events) { SettingLabel("Events", "ticket.fill", .purple) }
        } header: {
            Text("Tell me about")
        } footer: {
            Text([nothing, saved, events].compactMap { $0 }.joined(separator: " "))
        }
    }

    private var kinds: String {
        Interest.allCases.filter { walk.settings.interests.contains($0.rawValue) }.map(\.label).formatted(.list(type: .and, width: .narrow))
    }

    private var nothing: String? {
        WalkKind.allCases.contains(where: walk.settings.includes) ? nil : "Turn on at least one, or Walk mode has nothing to tell you about."
    }

    private var saved: String? {
        guard walk.settings.favorites else { return nil }
        return switch walk.savedCount {
        case 0: "Save a place with the heart, and you’ll hear about it when you’re near."
        case 1: "1 saved place to look out for."
        default: "\(walk.savedCount) saved places to look out for."
        }
    }

    private var events: String? { walk.settings.events ? "Events are ones on now or starting within two hours." : nil }
}

/// Which kinds of popular places count. Google is asked for some of them, and that takes tokens.
private struct KindsPage: View {
    private let walk = WalkMode.shared
    @Environment(AppModel.self) private var app

    var body: some View {
        Form {
            Section { rows { $0.isSight } } footer: {
                Text("This is for popular places. What you saved, what’s trending and events come up whatever kind they are.")
            }
            Section { rows { !$0.isSight } } footer: { Text([price, "They’re on every street, so expect more alerts."].compactMap { $0 }.joined(separator: " ")) }
        }
        .navigationTitle("Kinds of places")
        .navigationBarTitleDisplayMode(.inline)
        .sensoryFeedback(.selection, trigger: walk.settings.interests)
    }

    private func rows(_ belongs: (Interest) -> Bool) -> some View {
        ForEach(Interest.allCases.filter(belongs)) { interest in
            let isOn = walk.settings.interests.contains(interest.rawValue)
            Button { toggle(interest) } label: {
                HStack {
                    SettingLabel(interest.label, interest.symbol, interest.tint)
                    Spacer()
                    if isOn { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Color.brand) }
                }
            }
            .disabled(isOn && walk.settings.interests.count == 1)
            .accessibilityAddTraits(isOn ? .isSelected : [])
        }
    }

    /// Nil as long as the server doesn't say what it takes.
    private var price: String? {
        app.tokens.balance?.prices[.map].map { tokens in
            "To find these, World Guide asks Google Maps about every \(DistanceText.long(WalkSearchPolicy.moveBeforeRefresh)) on your way. That \(app.account.isSubscribed ? "can take" : "takes") up to \(tokens) tokens each time."
        }
    }

    private func toggle(_ interest: Interest) {
        let chosen = walk.settings.interests
        walk.settings.interests = Interest.allCases.map(\.rawValue).filter { chosen.contains($0) != ($0 == interest.rawValue) }
    }
}

private struct HowCloseSection: View {
    @Bindable private var walk = WalkMode.shared

    var body: some View {
        Section {
            Picker("How close", selection: $walk.settings.distance) {
                ForEach(WalkSettings.Distance.allCases) { Text($0.label).tag($0) }
            }
            .segmentedRow()
        } header: {
            Text("How close").nearSegments(.bottom)
        } footer: {
            let meters = walk.settings.distance.meters
            Text("Within \(DistanceText.long(meters)), about \(WalkCopy.minutes(meters)) minutes on foot.").nearSegments(.top)
        }
    }
}

private struct HowManySection: View {
    @Bindable private var walk = WalkMode.shared

    var body: some View {
        Section {
            Picker("How many", selection: $walk.settings.frequency) {
                ForEach(WalkSettings.Frequency.allCases) { Text($0.label).tag($0) }
            }
            .segmentedRow()
        } header: {
            Text("How many").nearSegments(.bottom)
        } footer: {
            Text(walk.settings.frequency.explanation + (walk.settings.favorites ? Self.saved : "")).nearSegments(.top)
        }
    }

    private static let saved = " Places you saved can come up in between, but each one at most once every three days."
}

private extension View {
    func segmentedRow() -> some View { modifier(SegmentedRow()) }
    func nearSegments(_ edge: Edge.Set) -> some View { modifier(NearSegments(edge: edge)) }
}

/// A segmented control as wide as the sections around it, without a row behind it. iOS never enlarges its words, so in
/// very large text every choice gets a row of its own.
private struct SegmentedRow: ViewModifier {
    @Environment(\.dynamicTypeSize) private var typeSize

    func body(content: Content) -> some View {
        if typeSize.isAccessibilitySize {
            content.pickerStyle(.inline).labelsHidden()
        } else {
            content.pickerStyle(.segmented).labelsHidden().listRowInsets(.init()).listRowBackground(Color.clear)
        }
    }
}

/// Pulls a heading or a note towards its segmented control. iOS makes every row 52 points high, and with nothing behind
/// it, that would be empty space.
private struct NearSegments: ViewModifier {
    let edge: Edge.Set
    @Environment(\.dynamicTypeSize) private var typeSize

    func body(content: Content) -> some View {
        content.padding(edge, typeSize.isAccessibilitySize ? 0 : -Space.s)
    }
}

private struct WhenSection: View {
    @Bindable private var walk = WalkMode.shared

    var body: some View {
        Section {
            Toggle("Only while I’m walking", isOn: $walk.settings.onlyWalking)
            Toggle("Quiet hours", isOn: $walk.settings.quietHours)
            if walk.settings.quietHours {
                DatePicker("From", selection: time($walk.settings.quietStart), displayedComponents: .hourAndMinute)
                DatePicker("To", selection: time($walk.settings.quietEnd), displayedComponents: .hourAndMinute)
            }
            Picker("Turn off after", selection: $walk.settings.autoOff) {
                ForEach(WalkSettings.AutoOff.allCases) { Text($0.label).tag($0) }
            }
        } header: {
            Text("When")
        } footer: {
            Text(Self.walking + (walk.settings.quietHours ? "\n\n" + Self.quiet : ""))
        }
    }

    private static let walking = "Only while walking means quiet in cars, on trains and on bikes. A slow bike ride can look like a walk."
    private static let quiet = "If you turn Walk mode on during quiet hours, it skips them once."

    /// Minutes after midnight, as the date a time picker wants.
    private func time(_ minutes: Binding<Int>) -> Binding<Date> {
        Binding {
            Calendar.current.date(bySettingHour: minutes.wrappedValue / 60, minute: minutes.wrappedValue % 60, second: 0, of: .now) ?? .now
        } set: { date in
            let parts = Calendar.current.dateComponents([.hour, .minute], from: date)
            minutes.wrappedValue = (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
        }
    }
}

// MARK: - What it said before

private struct HistorySection: View {
    private let walk = WalkMode.shared

    var body: some View {
        Section {
            NavigationLink { RecentAlertsPage().onOpen(log: .walkAlertsOpened) } label: {
                LabeledContent("Recent alerts", value: walk.recentAlerts.count, format: .number)
            }
            .accessibilityIdentifier("recentAlerts")
            if !walk.mutedPlaces.isEmpty {
                NavigationLink { MutedPlacesPage().onOpen(log: .walkMutedOpened) } label: {
                    LabeledContent("Muted places", value: walk.mutedPlaces.count, format: .number)
                }
            }
        } footer: {
            Text("Alerts stay on this iPhone only, for up to 30 days." + (walk.mutedPlaces.isEmpty ? "" : " Muted places stay muted until you unmute or save them."))
        }
    }
}

private struct RecentAlertsPage: View {
    private let walk = WalkMode.shared

    private struct Day: Identifiable {
        let id: Date
        let alerts: [WalkRecord]
    }

    var body: some View {
        List {
            ForEach(days) { day in
                Section {
                    ForEach(day.alerts) { AlertRow(alert: $0) }
                } header: {
                    Text(Self.name(of: day.id))
                } footer: {
                    if day.id == days.last?.id {
                        Text("If you clear this list, your iPhone still remembers for up to 30 days which places came up or where you spent a while, so you don’t hear about them again too soon.")
                    }
                }
            }
        }
        .overlay {
            if walk.recentAlerts.isEmpty {
                ContentUnavailableView("No alerts yet", systemImage: "bell",
                                       description: Text("Places Walk mode tells you about show up here."))
            }
        }
        .navigationTitle("Recent alerts")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !walk.recentAlerts.isEmpty { Button("Clear") { withAnimation(.appMedium) { walk.clearRecentAlerts() } } }
        }
    }

    private var days: [Day] {
        Dictionary(grouping: walk.recentAlerts) { Calendar.current.startOfDay(for: $0.date) }
            .map { Day(id: $0.key, alerts: $0.value) }
            .sorted { $0.id > $1.id }
    }

    /// "Today", "Yesterday", then "Tuesday, Dec 22" as on the page with events.
    private static func name(of day: Date) -> String {
        if Calendar.current.isDateInToday(day) { return "Today" }
        if Calendar.current.isDateInYesterday(day) { return "Yesterday" }
        return day.formatted(.dateTime.weekday(.wide).month(.abbreviated).day())
    }
}

private struct AlertRow: View {
    let alert: WalkRecord
    private let walk = WalkMode.shared
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        let isMuted = walk.isMuted(alert)
        // In very large text the time goes below. Next to it, long words in a name would break in two.
        let nameAndTime = textSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
        Button {
            Journey.log(.walkAlertReopened)
            walk.open(alert)
        } label: {
            HStack(alignment: .top, spacing: Space.m) {
                icon
                VStack(alignment: .leading, spacing: 2) {
                    nameAndTime {
                        Text(alert.name).font(.headline).frame(maxWidth: .infinity, alignment: .leading)
                        Text(alert.date, format: .dateTime.hour().minute()).font(.footnote).foregroundStyle(.secondary)
                    }
                    Text(alert.note).font(.subheadline).foregroundStyle(.secondary)
                    if isMuted {   // not a Label, because the line below the row would begin at its text
                        Text("\(Image(systemName: "bell.slash.fill")) Muted").font(.footnote).foregroundStyle(.secondary).accessibilityLabel("Muted")
                    }
                }
                .multilineTextAlignment(.leading)
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens the guide")
        .swipeActions {
            if isMuted {
                Button("Unmute", systemImage: "bell.fill") { walk.unmute(alert) }.tint(.blue)
            } else {
                Button("Mute", systemImage: "bell.slash.fill") { walk.mute(alert) }.tint(.orange)
            }
        }
        .animation(.appMedium, value: isMuted)
    }

    /// For an event it's the ticket from the choices on Walk mode's screen, because what's on matters
    /// more than what kind of place it's at.
    @ViewBuilder private var icon: some View {
        if alert.kind == .event {
            IconTile(symbol: "ticket.fill", tint: .purple, size: 36)
        } else {
            PlaceIcon(category: PlaceCategory(types: alert.types), size: 36)
        }
    }
}

private struct MutedPlacesPage: View {
    private let walk = WalkMode.shared
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        // In very large text the button goes below, as the time does in the list of recent alerts.
        let nameAndButton = textSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.s)) : AnyLayout(HStackLayout())
        List {
            Section {
                ForEach(walk.mutedPlaces) { place in
                    nameAndButton {
                        Text(place.name).frame(maxWidth: .infinity, alignment: .leading)
                        Button("Unmute") { withAnimation(.appMedium) { walk.unmute(place) } }
                            .buttonStyle(.bordered)
                            .buttonBorderShape(.capsule)
                    }
                }
            } footer: {
                if !walk.mutedPlaces.isEmpty { Text("Walk mode doesn’t mention these.") }
            }
        }
        .overlay {
            if walk.mutedPlaces.isEmpty { ContentUnavailableView("No muted places", systemImage: "bell.slash") }
        }
        .navigationTitle("Muted places")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct ExampleSection: View {
    private let walk = WalkMode.shared
    @Environment(\.scenePhase) private var scenePhase
    @State private var wasSent = false
    @State private var isBlocked = false

    var body: some View {
        Section {
            Button(wasSent ? "On its way" : "Send me an example", action: send)
                .disabled(wasSent)
                .accessibilityIdentifier("walkExample")
                .onChange(of: scenePhase) { _, phase in if phase == .background { isBlocked = false } }   // off to fix it
            if isBlocked { ProblemRows(problem: .notificationsOff) }
        } footer: {
            VStack(alignment: .leading, spacing: Space.l) {
                Text("It arrives in a few seconds, so you can lock your iPhone and see it come in.")
                Text("Your iPhone decides what’s close and makes the alerts itself. To find places, it sends World Guide’s server your location, rounded to about \(DistanceText.long(100)), and the IDs of places near you. The server keeps neither.")
            }
        }
    }

    private func send() {
        Task {
            wasSent = await walk.sendExample()
            withAnimation(.appMedium) { isBlocked = !wasSent }
            guard wasSent else { return }
            try? await Task.sleep(for: .seconds(12))   // iOS 27 can show it five seconds late
            wasSent = false
        }
    }
}
