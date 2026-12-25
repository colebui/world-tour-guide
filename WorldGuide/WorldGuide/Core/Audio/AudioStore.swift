import Foundation

/// Keeps the openings of narrations on the phone, so Listen is heard at once instead of after a
/// download. One is usually 15 to 25 seconds long and has 250 to 400 KB. The whole narration, which
/// can be 3 MB, is streamed while the opening plays.
final class AudioStore {
    static let shared = AudioStore(folder: CacheFolder("Narrations"))

    private let folder: CacheFolder
    private var fetching: [URL: Task<Void, Never>] = [:]
    /// A session of its own, because the shared one keeps a copy of what it downloads, and signing out
    /// has to leave nothing behind.
    private let session: URLSession

    init(folder: CacheFolder) {
        self.folder = folder
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.allowsConstrainedNetworkAccess = false   // not in Low Data Mode
        session = URLSession(configuration: configuration)
        Task(priority: .utility) { await folder.removeOld() }
    }

    /// The recording, if it's on the phone.
    func file(for remote: URL) -> URL? {
        let file = self.file(remote)
        return FileManager.default.fileExists(atPath: file.path) ? file : nil
    }

    /// Gets a recording ahead of time. When that fails, it's streamed instead.
    func fetch(_ remote: URL) {
        guard fetching[remote] == nil, file(for: remote) == nil else { return }
        fetching[remote] = Task {
            let reply = try? await session.data(from: remote)
            guard !Task.isCancelled else { return }
            fetching[remote] = nil
            guard let (data, response) = reply, (response as? HTTPURLResponse)?.statusCode == 200 else { return }
            try? folder.write(data, to: file(remote))
        }
    }

    /// Also drops what's still on its way.
    func removeAll() {
        fetching.values.forEach { $0.cancel() }
        fetching = [:]
        folder.removeAll()
    }

    private func file(_ remote: URL) -> URL { folder.file(for: remote.absoluteString, type: "mp3") }
}
