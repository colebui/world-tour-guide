import SwiftUI

/// Walk mode's button on the map, next to the profile. Green while it's on.
struct NearbyModeButton: View {
    @Environment(AppModel.self) private var app
    private let walk = WalkMode.shared

    var body: some View {
        Button { app.router.sheet = .nearbyAlerts } label: {
            Image(systemName: walk.isOn ? "figure.walk.motion" : "figure.walk")
                .font(.title3.weight(.semibold))
                .foregroundStyle(walk.isOn ? AnyShapeStyle(.white) : AnyShapeStyle(.primary))
                .contentTransition(.symbolEffect(.replace))
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .glassEffect(walk.isOn ? .regular.tint(.green).interactive() : .regular.interactive(), in: .circle)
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
        .animation(.appMedium, value: walk.isOn)
        .sensoryFeedback(.success, trigger: walk.isOn)
        .accessibilityLabel("Walk mode")
        .accessibilityValue(walk.isOn ? "On" : "Off")
        .accessibilityIdentifier("walkButton")
    }

    private func turnOn() async {
        await walk.turnOn()
        if walk.problem != nil { app.router.sheet = .nearbyAlerts }   // that screen says how to fix it
    }
}
