import Foundation
import OSLog
import StoreKit

/// Tells the server which Apple Account this copy of the app came with. Accounts that come with the same one belong to
/// one person, so they share the free days and the month's tokens (functions/src/people.ts).
///
/// It sends what the App Store signed for the app. In there is an ID that Apple made for this person in World Guide
/// alone. It says nothing about who they are, and because it's signed nobody can make one up.
enum AppStoreAccount {
    /// Not in a build from Xcode, where asking can bring up the App Store's sign-in.
    private static let canAsk = {
        #if DEBUG || targetEnvironment(simulator)
        false
        #else
        true
        #endif
    }()

    /// Nobody waits for this. When the App Store or our server doesn't answer, the account stays on its own until the
    /// app starts the next time.
    static func tellServer() async {
        guard canAsk else { return }
        struct Reply: Decodable {}
        do {
            let copy = try await AppTransaction.shared
            let _: Reply = try await Backend.post("appStoreAccount", ["app_transaction": copy.jwsRepresentation])
        } catch {
            Logger.app.notice("App Store account: \(error.localizedDescription, privacy: .public)")
        }
    }
}
