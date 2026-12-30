import Foundation

/// `-demo` runs the whole app on made-up data: no sign-in, no network, no API keys, nothing billed.
/// The UI tests use it, and it's safe for recording the app without showing a real account.
nonisolated enum DemoMode {
    static let isOn = arguments.contains("-demo") || isRunningUnitTests
    /// `-skipSetup` jumps past first-run setup, so a test can start on the map.
    static let skipsSetup = arguments.contains("-skipSetup") || isRunningUnitTests

    /// `-serverDelay 300` makes the made-up server take that many milliseconds for a guide, and
    /// `-noHeadStart` leaves out fetching guides ahead of the tap. For SpeedTests.
    static let serverDelay = Duration.milliseconds(UserDefaults.standard.integer(forKey: "serverDelay"))
    static let fetchesAhead = !arguments.contains("-noHeadStart")

    /// `-noTokens` is for someone who has used up their tokens. The made-up server then makes nothing new.
    static let hasNoTokens = arguments.contains("-noTokens")
    /// `-daysUsed` is for someone whose free days are over, and `-plus` for someone who has World Guide Plus.
    static let hasUsedDays = arguments.contains("-daysUsed")
    static let hasPlus = arguments.contains("-plus")
    /// `-ride` takes the person three kilometers further each time they come back to the app.
    static let isOnARide = arguments.contains("-ride")
    /// `-shop` opens a shop where everything is free.
    static let hasShop = arguments.contains("-shop")

    private static let arguments = ProcessInfo.processInfo.arguments
    /// Unit tests start the app behind them. It must not sign in to the real backend each time.
    private static let isRunningUnitTests = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
}
