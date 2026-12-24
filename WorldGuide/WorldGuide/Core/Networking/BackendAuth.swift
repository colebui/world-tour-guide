import FirebaseAppCheck
import FirebaseAuth
import Foundation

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
        return (try? JSONDecoder().decode(Reply.self, from: data))?.error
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
    static func headers() async -> [String: String] {
        if Auth.auth().currentUser == nil { _ = try? await Auth.auth().signInAnonymously() }
        async let idToken = Auth.auth().currentUser?.getIDToken()
        async let appCheck = AppCheck.appCheck().token(forcingRefresh: false)
        var headers: [String: String] = [:]
        if let token = try? await idToken { headers["Authorization"] = "Bearer \(token)" }
        if let token = try? await appCheck { headers["X-Firebase-AppCheck"] = token.token }
        return headers
    }

    /// Minutes from UTC. The backend works out the person's local day from it.
    static var tzOffsetMinutes: Int { TimeZone.current.secondsFromGMT() / 60 }
}
