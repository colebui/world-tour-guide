import FirebaseAppCheck
import FirebaseCore
import RevenueCat
import SwiftUI

@main
struct WorldGuideApp: App {
    /// Made with the first screen, not in `init`. After a restart iOS can run that before the phone is unlocked for the
    /// first time. Nothing stored can be read then, so people would see the setup again and lose their recent places.
    private static let app: AppModel = DemoMode.isOn ? .demo() : .live()

    init() {
        Perf.appLaunched()
        Journey.appLaunched()
        WalkMode.prepare()
        guard !DemoMode.isOn else { return }
        AppCheck.setAppCheckProviderFactory(AppProof.Factory())   // must come before configure()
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
