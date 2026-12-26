import FirebaseAppCheck
import FirebaseAuth
import Foundation
import OSLog
import UIKit

/// Where our Cloud Functions live. Only one URL is configured (in Secrets.swift); the others are the
/// same address with another function name. BackendCall.swift has the calls.
enum Backend {
    /// The address of a function, for both styles Google gives out:
    ///   https://us-central1-<project>.cloudfunctions.net/streamPlaceContent
    ///   https://streamplacecontent-<hash>-uc.a.run.app
    static func url(for function: String, base: String = Secrets.backendStreamURL) -> URL? {
        for known in ["streamPlaceContent", "getPlaceContent"] {
            if base.contains(known) {
                return URL(string: base.replacingOccurrences(of: known, with: function))
            }
            if base.contains(known.lowercased()) {
                return URL(string: base.replacingOccurrences(of: known.lowercased(), with: function.lowercased()))
            }
        }
        return nil
    }

    /// The `error` in a reply like `{"error": "daily_cap_reached", "message": "…"}`.
    static func errorCode(in data: Data) -> String? {
        struct Reply: Decodable { let error: String? }
        let code = (try? JSONDecoder().decode(Reply.self, from: data))?.error
        if code == "invalid_token" { BackendAuth.needsNewToken = true }
        if code == "missing_app_check" { AppProof.isRequired = true }
        return code
    }

    /// The same for a reply that arrives as a stream. Error replies are short.
    static func errorCode(in bytes: URLSession.AsyncBytes) async -> String? {
        var data = Data()
        do { for try await byte in bytes.prefix(4_096) { data.append(byte) } } catch {}
        return errorCode(in: data)
    }
}

/// Headers every call to our Cloud Functions carries: a Firebase ID token, so the backend knows who
/// is asking, and an App Check token, which proves the request comes from this app.
enum BackendAuth {
    private static var signingIn: Task<Void, Never>?
    /// The backend says the sign-in token has run out, while Firebase thinks it's still good. That happens when someone
    /// sets the phone's clock back.
    static var needsNewToken = false

    /// Makes sure there's an account to ask with, a guest one if need be. One sign-in at a time,
    /// because two at once would make two accounts.
    static func signIn() async {
        // On a locked iPhone iOS can say that no sign-in is stored although there is one, and Firebase only looks when the
        // app starts. A new guest account would take its place for good. So wait for the unlock, and then look again first.
        guard Auth.auth().currentUser == nil, UIApplication.shared.isProtectedDataAvailable else { return }
        let task = signingIn ?? Task {
            do {
                if let stored = try Auth.auth().getStoredUser(forAccessGroup: nil) {
                    try await Auth.auth().updateCurrentUser(stored)
                } else {
                    _ = try await Auth.auth().signInAnonymously()
                }
            } catch { Logger.app.error("sign-in: \(error.localizedDescription, privacy: .public)") }
            signingIn = nil
        }
        signingIn = task
        await task.value
    }

    static func headers() async -> [String: String] {
        await signIn()
        let isRenewing = needsNewToken
        needsNewToken = false
        async let idToken = Auth.auth().currentUser?.getIDToken(forcingRefresh: isRenewing)
        async let appCheck = AppCheck.appCheck().token(forcingRefresh: false).token   // 1.5 s at most, unless the server insists, see AppProof
        var headers: [String: String] = [:]
        if let token = try? await idToken { headers["Authorization"] = "Bearer \(token)" }
        if let token = try? await appCheck { headers["X-Firebase-AppCheck"] = token }
        return headers
    }

    /// Minutes from UTC. The backend works out the person's local day from it.
    static var tzOffsetMinutes: Int { TimeZone.current.secondsFromGMT() / 60 }
}
