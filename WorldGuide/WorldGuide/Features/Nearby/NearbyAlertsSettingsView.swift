import SwiftUI

/// Walk mode's screen: the switch, what to hear about, how often, and what it said before. Shown
/// from Settings, at the end of first-run setup, and as a sheet from the map.
struct NearbyAlertsSettingsView: View {
    private let walk = WalkMode.shared

    var body: some View {
        Form {
            Intro()
            SwitchSection()
            if let problem = walk.problem { ProblemSection(problem: problem) }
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
                Label(walk.status.title, systemImage: walk.status.symbol)
                    .contentTransition(.symbolEffect(.replace))
                    .accessibilityIdentifier("walkStatus")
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
        guard walk.isOn else { return "iOS shows a location arrow the whole time it's on. It never asks for “Always” access." }
        let end = walk.endsAt.map { "On until \($0.formatted(date: .omitted, time: .shortened))." } ?? "On until you turn it off."
        switch walk.alertsToday {
        case 0: return end
        case 1: return end + " 1 alert today."
        default: return end + " \(walk.alertsToday) alerts today."
        }
    }
}

private struct ProblemSection: View {
    let problem: WalkMode.Problem
    @Environment(\.openURL) private var openURL

    var body: some View {
        Section {
            HStack(alignment: .top, spacing: Space.m) {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.headline)
                    Text(message).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            .accessibilityElement(children: .combine)
            Button("Open Settings") { if let url = URL(string: page) { openURL(url) } }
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
        case .locationOff: "Choose “While Using the App”. That's enough, even with your iPhone locked."
        case .locationApproximate: "Without it, your iPhone only knows roughly which part of town you're in."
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
                NavigationLink { KindsPage() } label: { LabeledContent("Kinds of places", value: kinds).lineLimit(1) }
            }
            Toggle(isOn: $walk.settings.hot) { SettingLabel("Trending places", "flame.fill", .orange) }
            Toggle(isOn: $walk.settings.events) { SettingLabel("Events", "ticket.fill", .purple) }
        } header: {
            Text("Tell me about")
        } footer: {
            Text(saved + " Events are ones on now or starting within two hours.")
        }
    }

    private var kinds: String {
        Interest.allCases.filter { walk.settings.interests.contains($0.rawValue) }.map(\.label).formatted(.list(type: .and, width: .narrow))
    }

    private var saved: String {
        switch walk.savedCount {
        case 0: "Save a place with the heart, and you'll hear about it when you're near."
        case 1: "1 saved place to look out for."
        default: "\(walk.savedCount) saved places to look out for."
        }
    }
}

/// Which kinds of popular places count.
private struct KindsPage: View {
    private let walk = WalkMode.shared

    var body: some View {
        Form {
            Section {
                ForEach(Interest.allCases) { interest in
                    let isOn = walk.settings.interests.contains(interest.rawValue)
                    Button { toggle(interest) } label: {
                        HStack {
                            SettingLabel(interest.label, interest.symbol, interest.tint).foregroundStyle(.primary)
                            Spacer()
                            if isOn { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Color.brand) }
                        }
                    }
                    .disabled(isOn && walk.settings.interests.count == 1)
                    .accessibilityAddTraits(isOn ? .isSelected : [])
                }
            } footer: {
                Text("Food, drinks and shops are on every street, so expect more alerts with those on.")
            }
        }
        .navigationTitle("Kinds of places")
        .navigationBarTitleDisplayMode(.inline)
        .sensoryFeedback(.selection, trigger: walk.settings.interests)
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
            Text("How close")
        } footer: {
            Text("Within \(distance), about \(WalkCopy.minutes(walk.settings.distance.meters)) minutes on foot.")
        }
    }

    private var distance: String {
        Measurement(value: walk.settings.distance.meters, unit: UnitLength.meters).formatted(.measurement(width: .wide, usage: .road))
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
            Text("How many")
        } footer: {
            Text(walk.settings.frequency.explanation + " Places you saved always come through.")
        }
    }
}

private extension View {
    /// A segmented control as wide as the sections around it, without a row behind it.
    func segmentedRow() -> some View {
        pickerStyle(.segmented).labelsHidden().listRowInsets(.init()).listRowBackground(Color.clear)
    }
}

private struct WhenSection: View {
    @Bindable private var walk = WalkMode.shared

    var body: some View {
        Section {
            Toggle("Only while I'm walking", isOn: $walk.settings.onlyWalking)
            Toggle("Quiet hours", isOn: $walk.settings.quietHours)
            if walk.settings.quietHours {
                DatePicker("From", selection: time($walk.settings.quietStart), displayedComponents: .hourAndMinute)
                DatePicker("To", selection: time($walk.settings.quietEnd), displayedComponents: .hourAndMinute)
            }
            Picker("Turn off", selection: $walk.settings.autoOff) {
                ForEach(WalkSettings.AutoOff.allCases) { Text($0.label).tag($0) }
            }
        } header: {
            Text("When")
        } footer: {
            Text("Only while walking means quiet in cars, on trains and on bikes. If you turn Walk mode on during quiet hours, it skips them that night.")
        }
    }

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
            NavigationLink { RecentAlertsPage() } label: {
                LabeledContent("Recent alerts", value: walk.recentAlerts.count, format: .number)
            }
            .accessibilityIdentifier("recentAlerts")
            if !walk.mutedPlaces.isEmpty {
                NavigationLink { MutedPlacesPage() } label: {
                    LabeledContent("Muted places", value: walk.mutedPlaces.count, format: .number)
                }
            }
        } footer: {
            Text("Kept on this iPhone only, for 30 days.")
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
                Section(Self.name.string(from: day.id)) {
                    ForEach(day.alerts) { AlertRow(alert: $0) }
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

    /// "Today", "Yesterday", then dates.
    private static let name: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .medium
        formatter.doesRelativeDateFormatting = true
        return formatter
    }()
}

private struct AlertRow: View {
    let alert: WalkRecord
    private let walk = WalkMode.shared

    var body: some View {
        Button { walk.open(alert) } label: {
            HStack(alignment: .top, spacing: Space.m) {
                PlaceIcon(category: PlaceCategory(types: alert.types), size: 36)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(alert.name).font(.headline)
                        Spacer(minLength: Space.s)
                        Text(alert.date, format: .dateTime.hour().minute()).font(.footnote).foregroundStyle(.secondary)
                    }
                    Text(alert.note).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens the guide")
        .swipeActions {
            Button("Mute", systemImage: "bell.slash.fill") { walk.mute(alert) }.tint(.orange)
        }
    }
}

private struct MutedPlacesPage: View {
    private let walk = WalkMode.shared

    var body: some View {
        List {
            Section {
                ForEach(walk.mutedPlaces) { place in
                    HStack {
                        Text(place.name)
                        Spacer()
                        Button("Unmute") { withAnimation(.appMedium) { walk.unmute(place) } }
                            .buttonStyle(.bordered)
                            .buttonBorderShape(.capsule)
                    }
                }
            } footer: {
                if !walk.mutedPlaces.isEmpty { Text("Walk mode doesn't mention these.") }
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
    @State private var wasSent = false

    var body: some View {
        Section {
            Button(wasSent ? "On its way" : "Send me an example") {
                Task {
                    await walk.sendExample()
                    wasSent = walk.problem != .notificationsOff
                    try? await Task.sleep(for: .seconds(6))
                    wasSent = false
                }
            }
            .disabled(wasSent)
            .accessibilityIdentifier("walkExample")
        } footer: {
            VStack(alignment: .leading, spacing: Space.l) {
                Text("It arrives in five seconds, so you can lock your iPhone and see it come in.")
                Text("Your iPhone decides what's close and makes the alerts itself. To find places, it sends your location to World Guide's server, rounded to about 100 meters. The server doesn't keep it.")
            }
        }
    }
}
