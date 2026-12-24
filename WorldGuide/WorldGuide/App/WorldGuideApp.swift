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
    @State private var app: AppModel

    init() {
        Perf.mark(.launch)
        defer { WalkMode.shared.appDidLaunch() }   // after configure(), which it needs
        if DemoMode.isOn {
            _app = State(initialValue: .demo())
            return
        }
        AppCheck.setAppCheckProviderFactory(AppCheckFactory())   // must come before configure()
        FirebaseApp.configure()
        if Secrets.revenueCatAPIKey.hasPrefix("appl_") {
            Purchases.configure(withAPIKey: Secrets.revenueCatAPIKey)
        }
        _app = State(initialValue: .live())
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .connectsWalkMode()
                .environment(app)
                .task { await app.start() }
        }
    }
}
