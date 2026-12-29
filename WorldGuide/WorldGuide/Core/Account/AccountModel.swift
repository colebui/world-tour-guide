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
    /// Set by the server while a subscription is active. The app can't grant this to itself.
    private(set) var plan = Plan.free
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

    /// There was an account when the app started. iOS keeps the sign-in when someone deletes the app.
    let wasHereBefore: Bool

    @ObservationIgnored private var authHandle: AuthStateDidChangeListenerHandle?
    @ObservationIgnored private var usageListener: ListenerRegistration?
    /// `usedDays` is the server's latest word, not just what this phone had kept.
    @ObservationIgnored private var isUpToDate = false
    @ObservationIgnored private var appleNonce: String?
    @ObservationIgnored private let isDemo: Bool
    /// Clears what this phone keeps for the person: recents, guides, narration.
    @ObservationIgnored var onSignedOut: (() -> Void)?
    /// Stops whatever would still report to the server while it deletes the account.
    @ObservationIgnored var onDeleting: (() -> Void)?
    /// Today just became a free day. Gets which one it is, like 2 for the second of five.
    @ObservationIgnored var onFreeDay: ((Int) -> Void)?
    /// The server can't tell yet which person this account belongs to.
    @ObservationIgnored var onUnknownPerson: (() async -> Void)?
    /// The last account that the server knew, or heard about from here.
    @ObservationIgnored private var introduced: String?

    init() {
        isDemo = false
        wasHereBefore = Auth.auth().currentUser != nil
        authHandle = Auth.auth().addStateDidChangeListener { [weak self] _, user in
            self?.changed(to: user)
        }
    }

    /// A person who doesn't exist, for demo mode and tests.
    init(demo profile: Profile, usedDays: [String], plan: Plan = .free) {
        isDemo = true
        wasHereBefore = false
        self.profile = profile
        self.usedDays = usedDays
        self.plan = plan
    }

    var isSignedIn: Bool { profile.map { !$0.isGuest } ?? false }
    var isSubscribed: Bool { plan != .free }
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
        if !isDemo { await BackendAuth.signIn() }
    }

    private func changed(to user: User?) {
        profile = user.map {
            Profile(id: $0.uid, isGuest: $0.isAnonymous, email: $0.email, name: $0.displayName,
                    usesApple: $0.providerData.contains { $0.providerID == "apple.com" })
        }
        usageListener?.remove()
        usageListener = nil
        usedDays = nil
        isUpToDate = false
        plan = .free
        isDoneWithApple = false
        if let uid = user?.uid { follow(uid) }
    }

    /// Takes in what the server says about an account, now and whenever it changes.
    private func follow(_ uid: String) {
        usageListener?.remove()
        let record = Firestore.firestore().collection("users").document(uid)
        // Metadata changes too, because they say when the server has confirmed what this phone had kept.
        usageListener = record.addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, _ in
            guard let self, let snapshot else { return }   // the server refused, so what's known still holds
            let data = snapshot.data()
            let subscription = data?["subscription"] as? [String: Any]
            update(plan: subscription?["active"] as? Bool == true ? Plan(product: subscription?["productId"] as? String ?? "") : .free)
            let isFromServer = !snapshot.metadata.isFromCache
            update(usedDays: data?["usedDays"] as? [String] ?? [], isFromServer: isFromServer)
            if isFromServer { introduce(uid, person: data?["person"] as? String) }
        }
    }

    func update(plan: Plan) { if self.plan != plan { self.plan = plan } }

    /// Lets the server know which person an account belongs to, once while the app runs. The free days that person has used
    /// with other accounts then come in like any others. An account that the server knew before and doesn't any more was
    /// deleted on another phone, and this would bring it back.
    @discardableResult func introduce(_ id: String, person: String?) -> Task<Void, Never>? {
        guard introduced != id else { return nil }
        introduced = id
        guard person == nil else { return nil }
        return Task(priority: .utility) { await onUnknownPerson?() }
    }

    /// Takes in the days that count so far, and says so when today just became one. After a launch the
    /// days this phone had kept can be old, and today may have begun on another phone: that's no news.
    func update(usedDays days: [String], isFromServer: Bool) {
        let isNews = isUpToDate && isFromServer && usedDays?.contains(Self.today) == false && days.contains(Self.today)
        isUpToDate = isFromServer
        if usedDays != days { usedDays = days }
        if isNews, !isSubscribed { onFreeDay?(days.count) }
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
            let isTrouble = appleFailed(error, saying: "Apple couldn’t sign you in. Try again.")
            Journey.log(isTrouble ? .accountFailed : .accountAppleCancelled)
        case .success(let authorization):
            guard let apple = authorization.credential as? ASAuthorizationAppleIDCredential,
                  let credential = firebaseCredential(from: apple) else {
                Journey.log(.accountFailed)
                errorMessage = "Apple couldn’t sign you in. Try again."
                return
            }
            await linkOrSignIn(with: credential)
        }
    }

    /// Shows the message, unless the person just closed Apple's sheet. True if it was shown.
    @discardableResult func appleFailed(_ error: Error, saying message: String) -> Bool {
        Logger.app.error("Sign in with Apple: \(error.localizedDescription, privacy: .public)")
        guard (error as? ASAuthorizationError)?.code != .canceled else { return false }
        errorMessage = message
        return true
    }

    private func firebaseCredential(from apple: ASAuthorizationAppleIDCredential) -> AuthCredential? {
        guard let nonce = appleNonce, let token = apple.identityToken.flatMap({ String(data: $0, encoding: .utf8) }) else { return nil }
        appleNonce = nil
        return OAuthProvider.appleCredential(withIDToken: token, rawNonce: nonce, fullName: apple.fullName)
    }

    // MARK: - Email

    func signIn(email: String, password: String) async {
        await work {
            _ = try await Auth.auth().signIn(withEmail: email, password: password)
            Journey.log(.accountSignedIn, .email)
        }
    }

    func createAccount(email: String, password: String) async {
        guard password.count >= Self.minimumPasswordLength else {
            Journey.log(.accountFailed)
            errorMessage = "Use at least \(Self.minimumPasswordLength) characters for your password."
            return
        }
        await linkOrSignIn(with: EmailAuthProvider.credential(withEmail: email, password: password), isNewAccount: true)
        if isSignedIn { try? await Auth.auth().currentUser?.sendEmailVerification() }
    }

    func sendPasswordReset(to email: String) async {
        Journey.log(.accountPasswordForgotten)
        // The same words whether or not the address has an account, so this can't be used to find out.
        _ = try? await Auth.auth().sendPasswordReset(withEmail: email)
        notice = "If there’s an account for \(email), a reset link is on its way."
    }

    // MARK: - Leaving

    func signOut() async {
        guard !isDemo else { return }
        Journey.log(.accountSignedOut)
        await work { try Auth.auth().signOut() }
        onSignedOut?()
        await start()
    }

    private static let notDeleted = "Your account couldn’t be deleted. Check your connection and try again."
    /// Apple has confirmed and its part is over, so another try to delete needs only our server. If just the server's
    /// answer got lost, the login is gone already, and Firebase wouldn't take another confirmation.
    private(set) var isDoneWithApple = false

    /// Deletes everything: saved places, usage records and the account itself. The server does the
    /// deleting, so it can't be left half done if the app closes.
    ///
    /// People who signed in with Apple confirm with Apple first. That proves it's them, and gives us
    /// the one-time code needed to end World Guide's access to their Apple Account.
    func deleteAccount(confirmedBy apple: ASAuthorizationAppleIDCredential? = nil) async -> Bool {
        guard !isDemo else { return false }
        Journey.log(.accountDeleteConfirmed)
        guard let user = Auth.auth().currentUser else {   // offline since the first launch
            errorMessage = Self.notDeleted
            return false
        }
        let time = BackgroundTime("Delete the account")   // also when the phone is put away right after confirming
        time.begin()
        isWorking = true
        errorMessage = nil
        defer { isWorking = false; time.end() }
        do {
            if let apple, let credential = firebaseCredential(from: apple) {
                // Firebase doesn't throw when the Apple Account belongs to another World Guide account. Without this
                // check that account would lose its access to Apple.
                let confirmed = try await user.reauthenticate(with: credential)
                guard confirmed.user.uid == user.uid else { throw AuthErrorCode.userMismatch }
                isDoneWithApple = await endAppleAccess(apple.authorizationCode)
            }
            onDeleting?()
            // What's deleted looks like a new account, and the app would begin to ask for things with it.
            usageListener?.remove()
            // So the free days don't start over on this iPhone. The account goes all the same when Apple is slow.
            let proof = try? await Backend.wait(for: .seconds(3)) { await AppStoreAccount.proof() }
            // Firebase lets the app itself delete a login only shortly after signing in, so the server does it.
            // Only this phone knows which journey is this person's.
            struct Request: Encodable { let deleteLogin = true; let app_transaction, device_token, journey: String? }
            struct Reply: Decodable {}
            let request = Request(app_transaction: proof?.app_transaction, device_token: proof?.device_token, journey: Journey.current?.id)
            let _: Reply = try await Backend.post("deleteUserData", request, timeout: 60)
            Journey.current?.wasDeleted()
            try? await user.delete()   // an older server leaves the login
            try? Auth.auth().signOut()
        } catch {
            Logger.app.error("delete account: \(error.localizedDescription, privacy: .public)")
            Journey.log(.accountDeleteFailed)
            follow(user.uid)
            errorMessage = Self.notDeleted
            return false
        }
        onSignedOut?()
        await start()
        return true
    }

    /// Takes World Guide off the list of apps that use someone's Apple Account. Firebase can only do
    /// this once an Apple key is set up in its console. Without it the account is still deleted.
    /// False when only the connection was missing, so it's worth another try.
    private func endAppleAccess(_ code: Data?) async -> Bool {
        guard let code = code.flatMap({ String(data: $0, encoding: .utf8) }) else { return true }
        do {
            try await Auth.auth().revokeToken(withAuthorizationCode: code)
            return true
        } catch {
            Logger.app.error("end Apple access: \(error.localizedDescription, privacy: .public)")
            return (error as NSError).code != AuthErrorCode.networkError.rawValue
        }
    }

    // MARK: - Helpers

    /// Upgrades the guest account when possible. If the Apple ID or email already has an account,
    /// signs in to that one instead.
    private func linkOrSignIn(with credential: AuthCredential, isNewAccount: Bool = false) async {
        let way: Journey.Detail = credential.provider == "apple.com" ? .apple : .email
        await work {
            if let guest = Auth.auth().currentUser, guest.isAnonymous {
                do {
                    let result = try await guest.link(with: credential)
                    self.changed(to: result.user)   // linking doesn't trigger the auth listener
                    Journey.log(.accountSignedUp, way)
                    return
                } catch let error as NSError where !isNewAccount && Self.alreadyHasAccount(error) {
                    // Apple credentials work once. Firebase hands back a fresh one to sign in with.
                    let updated = error.userInfo[AuthErrorUserInfoUpdatedCredentialKey] as? AuthCredential
                    _ = try await Auth.auth().signIn(with: updated ?? credential)
                    Journey.log(.accountSignedIn, way)
                    return
                }
            }
            _ = try await Auth.auth().signIn(with: credential)
            Journey.log(.accountSignedIn, way)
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
        do {
            try await action()
        } catch {
            errorMessage = Self.message(for: error as NSError)
            Journey.log(.accountFailed)
        }
    }

    /// Plain words, and nothing that reveals whether an address has an account.
    private static func message(for error: NSError) -> String {
        switch AuthErrorCode(rawValue: error.code) {
        case .wrongPassword, .userNotFound, .invalidCredential, .invalidEmail, .userDisabled:
            "That email and password don’t match an account."
        case .emailAlreadyInUse, .credentialAlreadyInUse:
            "That didn’t work. If you already have an account, sign in instead."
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
