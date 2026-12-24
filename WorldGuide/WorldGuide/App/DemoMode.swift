import Foundation

/// `-demo` runs the whole app on made-up data: no sign-in, no network, no API keys, nothing billed.
/// The UI tests use it, and it's safe for recording the app without showing a real account.
nonisolated enum DemoMode {
    static let isOn = ProcessInfo.processInfo.arguments.contains("-demo")
    /// `-skipSetup` jumps past first-run setup, so a test can start on the map.
    static let skipsSetup = ProcessInfo.processInfo.arguments.contains("-skipSetup")
}
