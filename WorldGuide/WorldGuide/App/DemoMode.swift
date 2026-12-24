import Foundation

/// `-demo` runs the whole app on made-up data: no sign-in, no network, no API keys, nothing billed.
/// The UI tests use it, and it's safe for recording the app without showing a real account.
nonisolated enum DemoMode {
    static let isOn = arguments.contains("-demo") || isRunningUnitTests
    /// `-skipSetup` jumps past first-run setup, so a test can start on the map.
    static let skipsSetup = arguments.contains("-skipSetup") || isRunningUnitTests

    private static let arguments = ProcessInfo.processInfo.arguments
    /// Unit tests start the app behind them. It must not sign in to the real backend each time.
    private static let isRunningUnitTests = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
}
