import AppIntents

/// "Start Walk mode in World Guide", for Siri, Shortcuts and the Action button.
nonisolated struct StartWalkMode: AppIntent {
    static let title: LocalizedStringResource = "Start Walk mode"
    static let description = IntentDescription("Tells you when you walk near a place you saved or somewhere worth a look.")
    /// iOS only lets a visible app start following the location.
    static let supportedModes: IntentModes = .foreground(.immediate)

    @MainActor func perform() async throws -> some IntentResult & ProvidesDialog {
        let walk = WalkMode.shared
        await walk.turnOn(startingOver: true)
        let hasNothing = walk.status == .nothingChosen
        walk.shouldShowScreen = walk.problem != nil || hasNothing
        return .result(dialog: Self.answer(walk.problem, hasNothing: hasNothing))
    }

    static func answer(_ problem: WalkMode.Problem?, hasNothing: Bool) -> IntentDialog {
        switch problem {
        case nil where hasNothing: "Walk mode is on, but it has nothing to tell you about yet."
        case nil: "Walk mode is on. Enjoy your walk."
        case .locationApproximate: "Walk mode is on, but Precise Location is off, so it can't tell you about places yet."
        case .locationOff: "Walk mode can't start, because World Guide isn't allowed to use your location."
        case .notificationsOff: "Walk mode can't start, because World Guide isn't allowed to send notifications."
        }
    }
}

nonisolated struct StopWalkMode: AppIntent {
    static let title: LocalizedStringResource = "Stop Walk mode"
    static let description = IntentDescription("Turns off alerts about places you walk past.")

    @MainActor func perform() async throws -> some IntentResult & ProvidesDialog {
        WalkMode.shared.turnOff()
        return .result(dialog: "Walk mode is off.")
    }
}

nonisolated struct WorldGuideShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: StartWalkMode(),
                    phrases: ["Start Walk mode in \(.applicationName)", "Start a walk with \(.applicationName)"],
                    shortTitle: "Start Walk mode", systemImageName: "figure.walk.motion")
        AppShortcut(intent: StopWalkMode(),
                    phrases: ["Stop Walk mode in \(.applicationName)", "End my walk with \(.applicationName)"],
                    shortTitle: "Stop Walk mode", systemImageName: "figure.walk")
    }
}
