import FirebaseAppCheck
import FirebaseCore
import RevenueCat
import SwiftUI

/// Proves to the backend that requests come from this app on a real iPhone (App Attest). The
/// Simulator can't do that, so it uses a debug token that has to be allowed in the Firebase console.
private final class AppCheckFactory: NSObject, AppCheckProviderFactory {
    func createProvider(with app: FirebaseApp) -> AppCheckProvider? {
        #if targetEnvironment(simulator)
        AppCheckDebugProvider(app: app)
        #else
        AppAttestProvider(app: app)
        #endif
    }
}

@main
struct WorldGuideApp: App {
    /// Made with the first screen, not in `init`. After a restart iOS can run that before the phone is unlocked for the
    /// first time. Nothing stored can be read then, so people would see the setup again and lose their recent places.
    private static let app: AppModel = DemoMode.isOn ? .demo() : .live()

    init() {
        Perf.appLaunched()
        WalkMode.prepare()
        guard !DemoMode.isOn else { return }
        AppCheck.setAppCheckProviderFactory(AppCheckFactory())   // must come before configure()
        FirebaseApp.configure()
        if Secrets.revenueCatAPIKey.hasPrefix("appl_") {
            Purchases.configure(withAPIKey: Secrets.revenueCatAPIKey)
        }
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .connectsWalkMode()
                .environment(Self.app)
                .task { await Self.app.start() }
        }
    }
}
