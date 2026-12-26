@preconcurrency import FirebaseAppCheck
import FirebaseCore
import Foundation
import OSLog

/// Proves to the backend that requests come from this app on a real iPhone (Apple's App Attest). The Simulator can't do
/// that, so it uses a debug token that has to be allowed in the Firebase console.
///
/// Firebase asks for the proof before our requests, and also before its own: after an hour the sign-in has to be renewed,
/// and that waits for the proof first. Apple and Google have to answer for it, and now and then one of them doesn't for a
/// while. So the limit is in here, where it holds for everyone who asks.
final class AppProof: NSObject, AppCheckProvider {
    /// The server doesn't answer without it, so it's worth any wait.
    static var isRequired = false

    private let proof: Extra<AppCheckToken>

    init(from source: AppCheckProvider, within limit: Duration = .milliseconds(1_500)) {
        proof = Extra(within: limit) {
            do { return try await source.getToken() } catch {
                Logger.network.error("App Check: \(error.localizedDescription, privacy: .public)")
                return nil
            }
        } whenLate: {
            // Firebase went on without this one. Asked again, it picks it up at once and keeps it on the phone.
            Task { _ = try? await AppCheck.appCheck().token(forcingRefresh: false) }
        }
    }

    func getToken() async throws -> AppCheckToken {
        guard let token = await proof.value(isRequired: Self.isRequired) else { throw URLError(.timedOut) }
        return token
    }

    /// What Firebase wants to be given before `configure()`.
    final class Factory: NSObject, AppCheckProviderFactory {
        func createProvider(with app: FirebaseApp) -> AppCheckProvider? {
            #if targetEnvironment(simulator)
            AppCheckDebugProvider(app: app).map { AppProof(from: $0) }
            #else
            AppAttestProvider(app: app).map { AppProof(from: $0) }
            #endif
        }
    }
}

/// Something that's good to have along and not worth a long wait. Whoever asks waits a moment for it and then goes on
/// without. It's still being fetched then, and until it's there nobody waits for it again.
final class Extra<Value: Sendable> {
    private let limit: Duration
    private let fetch: () async -> Value?
    private let whenLate: () -> Void
    private var fetching: Task<Value?, Never>?
    private var isLate = false
    /// It's here, and nobody has it yet: whoever asked had gone on already. The next one gets it.
    private var spare: Value?

    /// `whenLate` is called when it has come after all, but someone went on without it.
    init(within limit: Duration, _ fetch: @escaping () async -> Value?, whenLate: @escaping () -> Void = {}) {
        self.limit = limit
        self.fetch = fetch
        self.whenLate = whenLate
    }

    /// `isRequired` is for someone who can't go on without it, and waits for as long as it takes.
    func value(isRequired: Bool = false) async -> Value? {
        if let spare {
            self.spare = nil
            return spare
        }
        let task = fetching ?? Task {
            let value = await fetch()
            let wasLate = isLate
            (fetching, isLate, spare) = (nil, false, value)
            if wasLate, value != nil { whenLate() }
            return value
        }
        fetching = task
        if isLate, !isRequired { return nil }
        do {
            let value = isRequired ? await task.value : try await Backend.wait(for: limit) { await task.value }
            spare = nil
            return value
        }
        catch is CancellationError { return nil }   // whoever asked doesn't need it anymore
        catch {
            isLate = fetching == task
            return nil
        }
    }
}
