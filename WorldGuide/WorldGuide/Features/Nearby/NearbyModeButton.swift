import SwiftUI

/// Walk mode's button on the map, next to the profile. Green while alerts can come.
struct NearbyModeButton: View {
    @Environment(AppModel.self) private var app
    private let walk = WalkMode.shared

    /// Raw values are what VoiceOver says.
    private enum Look: String {
        case off = "Off", on = "On", paused = "Paused", quiet = "On, quiet hours", stuck = "On, but it needs your attention"

        var symbol: String {
            switch self {
            case .off: "figure.walk"
            case .on: "figure.walk.motion"
            case .paused: "pause.fill"
            case .quiet: "moon.fill"
            case .stuck: "exclamationmark.triangle.fill"
            }
        }
    }

    private var look: Look {
        guard walk.isOn else { return .off }
        if walk.problem != nil { return .stuck }
        return switch walk.status {
        case .paused: .paused
        case .quiet: .quiet
        case .nothingChosen: .stuck
        default: .on
        }
    }

    var body: some View {
        let look = look
        Button { app.router.sheet = .nearbyAlerts } label: {
            Image(systemName: look.symbol)
                .font(.title3.weight(.semibold))
                .foregroundStyle(look == .on ? AnyShapeStyle(.white) : AnyShapeStyle(.primary))
                .contentTransition(.symbolEffect(.replace))
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .glassEffect(look == .on ? .regular.tint(.greenFill).interactive() : .regular.interactive(), in: .circle)
        // In very large text this menu also says what the button is. The buttons next to it, which have no
        // menu, show their name in large letters instead.
        .contextMenu {
            if walk.isOn {
                Button("Turn off Walk mode", systemImage: "figure.walk") { walk.turnOff() }
                if case .paused = walk.status {
                    Button("Resume alerts", systemImage: "play") { walk.resume() }
                } else {
                    Button("Pause for an hour", systemImage: "pause") { walk.pause() }
                }
            } else {
                Button("Turn on Walk mode", systemImage: "figure.walk.motion") { Task { await turnOn() } }
            }
        }
        .animation(.appMedium, value: look)
        .sensoryFeedback(trigger: look) { old, new in
            if old == .off || new == .off { return .success }
            return old == .paused || new == .paused ? .selection : nil
        }
        .accessibilityLabel("Walk mode")
        .accessibilityValue(look.rawValue)
        .accessibilityIdentifier("walkButton")
    }

    private func turnOn() async {
        await walk.turnOn()
        if walk.problem != nil { app.router.sheet = .nearbyAlerts }   // that screen says how to fix it
    }
}
