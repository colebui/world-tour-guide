import Foundation
import FirebaseAuth
import FirebaseAppCheck

/// Headers every call to our Cloud Functions carries: a Firebase ID token (so the backend can
/// attribute and meter the request) and an App Check token. Shared by ContentService and
/// ItineraryChatService.
enum BackendAuth {
    /// Auth + App Check headers for an outbound request. Signs in anonymously first if needed.
    static func headers() async -> [String: String] {
        if Auth.auth().currentUser == nil { _ = try? await Auth.auth().signInAnonymously() }
        var headers: [String: String] = [:]
        if let token = try? await Auth.auth().currentUser?.getIDToken() {
            headers["Authorization"] = "Bearer \(token)"
        }
        if let appCheck = try? await AppCheck.appCheck().token(forcingRefresh: false) {
            headers["X-Firebase-AppCheck"] = appCheck.token
        }
        return headers
    }

    /// The device's UTC offset in minutes. The backend derives the user's local day from it.
    static var tzOffsetMinutes: Int { TimeZone.current.secondsFromGMT() / 60 }
}
