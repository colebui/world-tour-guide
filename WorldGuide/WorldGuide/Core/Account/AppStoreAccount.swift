import DeviceCheck
import Foundation
import OSLog
import StoreKit

/// Tells the server which Apple Account this copy of the app came with. Accounts that come with the same one belong to
/// one person, so they share the free days and the month's tokens (functions/src/people.ts).
///
/// It sends what the App Store signed for the app. In there is an ID that Apple made for this person in World Guide
/// alone. It says nothing about who they are, and because it's signed nobody can make one up.
///
/// With it goes a token from Apple that stands for this iPhone. When an account is deleted, the server has Apple mark the
/// iPhone, so that the free days don't start over (functions/src/phoneMark.ts).
enum AppStoreAccount {
    /// Not in a build from Xcode, where asking can bring up the App Store's sign-in.
    private static let canAsk = {
        #if DEBUG || targetEnvironment(simulator)
        false
        #else
        true
        #endif
    }()

    /// What Apple says about this copy of the app and this iPhone, for one request. The names are the server's.
    struct Proof: Encodable, Sendable {
        let app_transaction: String
        /// Only Apple can read it. Nil when it didn't give one.
        let device_token: String?
    }

    /// Nil when the App Store doesn't answer.
    static func proof() async -> Proof? {
        guard canAsk else { return nil }
        do {
            let copy = try await AppTransaction.shared
            let phone = try? await DCDevice.current.generateToken()
            return Proof(app_transaction: copy.jwsRepresentation, device_token: phone?.base64EncodedString())
        } catch {
            Logger.app.notice("App Store account: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    /// Nobody waits for this. When the App Store or our server doesn't answer, the account stays on its own until the
    /// app starts the next time.
    static func tellServer() async {
        guard let proof = await proof() else { return }
        struct Reply: Decodable {}
        do {
            let _: Reply = try await Backend.post("appStoreAccount", proof)
        } catch {
            Logger.app.notice("App Store account: \(error.localizedDescription, privacy: .public)")
        }
    }
}
