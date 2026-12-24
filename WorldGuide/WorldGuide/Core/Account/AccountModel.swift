import AuthenticationServices
import CryptoKit
import FirebaseAuth
import FirebaseFirestore
import Foundation
import Observation
import OSLog

/// Who is using the app. Everyone starts as a guest with a silent anonymous account, so the backend
/// can tell people apart. Signing in upgrades that same account, so saved places and free days carry
/// over.
@Observable
final class AccountModel {
    /// Nil until Firebase answers, which takes a moment on first launch.
    private(set) var profile: Profile?
    /// The days that counted as free days so far, like "2026-12-24". Nil while unknown.
    private(set) var usedDays: [String]?
    /// Set by the server when a subscription is active. The app can't grant this to itself.
    private(set) var isSubscribed = false
    private(set) var isWorking = false
    var errorMessage: String?
    /// Something worth confirming, like "Check your email".
    var notice: String?

    struct Profile: Equatable {
        let id: String
        let isGuest: Bool
        let email: String?
        let name: String?
        let usesApple: Bool
    }

    /// Same number as FREE_ACTIVE_DAYS in functions/src/metering.ts. For display only.
    static let freeDays = 5
    static let minimumPasswordLength = 10

    @ObservationIgnored private var authHandle: AuthStateDidChangeListenerHandle?
    @ObservationIgnored private var usageListener: ListenerRegistration?
    @ObservationIgnored private var appleNonce: String?
    @ObservationIgnored private let isDemo: Bool
    /// Clears what this phone keeps for the person: recents, guides, narration.
    @ObservationIgnored var onSignedOut: (() -> Void)?
    /// Stops whatever would still report to the server while it deletes the account.
    @ObservationIgnored var onDeleting: (() -> Void)?

    init() {
        isDemo = false
        authHandle = Auth.auth().addStateDidChangeListener { [weak self] _, user in
            self?.changed(to: user)
        }
    }

    /// A person who doesn't exist, for demo mode and tests.
    init(demo profile: Profile, usedDays: [String]) {
        isDemo = true
        self.profile = profile
        self.usedDays = usedDays
    }

    var isSignedIn: Bool { profile.map { !$0.isGuest } ?? false }
    /// Free days left, or nil while unknown.
    var freeDaysLeft: Int? { usedDays.map { max(0, Self.freeDays - $0.count) } }
    /// Opening a guide doesn't use up a free day, because today already counts as one or there's a
    /// subscription.
    var isTodayOpen: Bool { isSubscribed || usedDays?.contains(Self.today) == true }
    /// The free days are gone, today isn't one of them, and there's no subscription.
    var needsPlus: Bool { freeDaysLeft == 0 && !isTodayOpen }
    /// Today the way the server writes it down, in the person's own time zone.
    static var today: String { Date.now.formatted(Date.ISO8601FormatStyle(timeZone: .current).year().month().day()) }
    var displayName: String {
        guard let profile, !profile.isGuest else { return "Guest" }
        return profile.name ?? profile.email ?? "Signed in"
    }

    /// Makes sure there's an account to work with. Called at launch, so the first guide doesn't wait.
    func start() async {
        guard !isDemo, Auth.auth().currentUser == nil else { return }
        do { _ = try await Auth.auth().signInAnonymously() }
        catch { Logger.app.error("guest sign-in: \(error.localizedDescription, privacy: .public)") }
    }

    private func changed(to user: User?) {
        profile = user.map {
            Profile(id: $0.uid, isGuest: $0.isAnonymous, email: $0.email, name: $0.displayName,
                    usesApple: $0.providerData.contains { $0.providerID == "apple.com" })
        }
        usageListener?.remove()
        usageListener = nil
        usedDays = nil
        isSubscribed = false
        guard let uid = user?.uid else { return }
        usageListener = Firestore.firestore().collection("users").document(uid).addSnapshotListener { [weak self] snapshot, _ in
            guard let self else { return }
            let data = snapshot?.data()
            isSubscribed = (data?["subscription"] as? [String: Any])?["active"] as? Bool ?? false
            usedDays = data?["usedDays"] as? [String] ?? []
        }
    }

    // MARK: - Sign in with Apple

    /// Prepares Apple's request. The random nonce ties Apple's answer to this one request, so a
    /// stolen answer can't be replayed.
    func prepareAppleRequest(_ request: ASAuthorizationAppleIDRequest) {
        let nonce = Self.randomNonce()
        appleNonce = nonce
        request.requestedScopes = [.fullName, .email]
        request.nonce = SHA256.hash(data: Data(nonce.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    func finishAppleSignIn(_ result: Result<ASAuthorization, Error>) async {
        switch result {
        case .failure(let error):
            if (error as? ASAuthorizationError)?.code != .canceled { errorMessage = "Apple couldn't sign you in. Try again." }
        case .success(let authorization):
            guard let apple = authorization.credential as? ASAuthorizationAppleIDCredential,
                  let credential = firebaseCredential(from: apple) else {
                errorMessage = "Apple couldn't sign you in. Try again."
                return
            }
            await linkOrSignIn(with: credential)
        }
    }

    private func firebaseCredential(from apple: ASAuthorizationAppleIDCredential) -> AuthCredential? {
        guard let nonce = appleNonce, let token = apple.identityToken.flatMap({ String(data: $0, encoding: .utf8) }) else { return nil }
        appleNonce = nil
        return OAuthProvider.appleCredential(withIDToken: token, rawNonce: nonce, fullName: apple.fullName)
    }

    // MARK: - Email

    func signIn(email: String, password: String) async {
        await work { _ = try await Auth.auth().signIn(withEmail: email, password: password) }
    }

    func createAccount(email: String, password: String) async {
        guard password.count >= Self.minimumPasswordLength else {
            errorMessage = "Use at least \(Self.minimumPasswordLength) characters for your password."
            return
        }
        await linkOrSignIn(with: EmailAuthProvider.credential(withEmail: email, password: password), isNewAccount: true)
        if isSignedIn { try? await Auth.auth().currentUser?.sendEmailVerification() }
    }

    func sendPasswordReset(to email: String) async {
        // The same words whether or not the address has an account, so this can't be used to find out.
        _ = try? await Auth.auth().sendPasswordReset(withEmail: email)
        notice = "If there's an account for \(email), a reset link is on its way."
    }

    // MARK: - Leaving

    func signOut() async {
        guard !isDemo else { return }
        await work { try Auth.auth().signOut() }
        onSignedOut?()
        await start()
    }

    /// Deletes everything: saved places, usage records and the account itself. The server does the
    /// deleting, so it can't be left half done if the app closes.
    ///
    /// People who signed in with Apple confirm with Apple first. That proves it's them, and gives us
    /// the one-time code needed to end World Guide's access to their Apple Account.
    func deleteAccount(confirmedBy apple: ASAuthorizationAppleIDCredential? = nil) async -> Bool {
        guard !isDemo, let user = Auth.auth().currentUser else { return false }
        isWorking = true
        errorMessage = nil
        defer { isWorking = false }
        do {
            if let apple, let credential = firebaseCredential(from: apple) {
                try await user.reauthenticate(with: credential)
                await endAppleAccess(apple.authorizationCode)
            }
            onDeleting?()
            guard let url = Backend.url(for: "deleteUserData") else { throw URLError(.badURL) }
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            for (name, value) in await BackendAuth.headers() { request.setValue(value, forHTTPHeaderField: name) }
            // Firebase lets the app itself delete a login only shortly after signing in, so the server does it.
            request.httpBody = try JSONEncoder().encode(["deleteLogin": true])
            let (_, response) = try await URLSession.shared.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
            try? await user.delete()   // an older server leaves the login
            try? Auth.auth().signOut()
        } catch {
            Logger.app.error("delete account: \(error.localizedDescription, privacy: .public)")
            errorMessage = "Your account couldn't be deleted. Check your connection and try again."
            return false
        }
        onSignedOut?()
        await start()
        return true
    }

    /// Takes World Guide off the list of apps that use someone's Apple Account. Firebase can only do
    /// this once an Apple key is set up in its console. Without it the account is still deleted.
    private func endAppleAccess(_ code: Data?) async {
        guard let code = code.flatMap({ String(data: $0, encoding: .utf8) }) else { return }
        do { try await Auth.auth().revokeToken(withAuthorizationCode: code) }
        catch { Logger.app.error("end Apple access: \(error.localizedDescription, privacy: .public)") }
    }

    // MARK: - Helpers

    /// Upgrades the guest account when possible. If the Apple ID or email already has an account,
    /// signs in to that one instead.
    private func linkOrSignIn(with credential: AuthCredential, isNewAccount: Bool = false) async {
        await work {
            if let guest = Auth.auth().currentUser, guest.isAnonymous {
                do {
                    let result = try await guest.link(with: credential)
                    self.changed(to: result.user)   // linking doesn't trigger the auth listener
                    return
                } catch let error as NSError where !isNewAccount && Self.alreadyHasAccount(error) {
                    // Apple credentials work once. Firebase hands back a fresh one to sign in with.
                    let updated = error.userInfo[AuthErrorUserInfoUpdatedCredentialKey] as? AuthCredential
                    _ = try await Auth.auth().signIn(with: updated ?? credential)
                    return
                }
            }
            _ = try await Auth.auth().signIn(with: credential)
        }
    }

    private static func alreadyHasAccount(_ error: NSError) -> Bool {
        [AuthErrorCode.credentialAlreadyInUse.rawValue, AuthErrorCode.emailAlreadyInUse.rawValue,
         AuthErrorCode.providerAlreadyLinked.rawValue].contains(error.code)
    }

    private func work(_ action: () async throws -> Void) async {
        isWorking = true
        errorMessage = nil
        defer { isWorking = false }
        do { try await action() }
        catch { errorMessage = Self.message(for: error as NSError) }
    }

    /// Plain words, and nothing that reveals whether an address has an account.
    private static func message(for error: NSError) -> String {
        switch AuthErrorCode(rawValue: error.code) {
        case .wrongPassword, .userNotFound, .invalidCredential, .invalidEmail, .userDisabled:
            "That email and password don't match an account."
        case .emailAlreadyInUse, .credentialAlreadyInUse:
            "That didn't work. If you already have an account, sign in instead."
        case .weakPassword: "Choose a longer password."
        case .networkError: "Check your connection and try again."
        case .tooManyRequests: "Too many tries. Wait a few minutes, then try again."
        default: "Something went wrong. Try again."
        }
    }

    private static func randomNonce() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        precondition(status == errSecSuccess, "The system couldn't make random numbers")
        return bytes.map { String(format: "%02x", $0) }.joined()
    }
}
