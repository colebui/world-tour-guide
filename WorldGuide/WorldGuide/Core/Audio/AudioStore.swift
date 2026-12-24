import Foundation

/// Keeps the openings of narrations on the phone, so Listen is heard at once instead of after a
/// download. One is about ten seconds long and 160 KB. The whole narration, which can be 3 MB, is
/// streamed while the opening plays.
final class AudioStore {
    static let shared = AudioStore(folder: CacheFolder("Narrations"))

    private let folder: CacheFolder
    private var fetching: Set<URL> = []

    init(folder: CacheFolder) {
        self.folder = folder
        Task(priority: .utility) { await Self.removeOld(in: folder) }
    }

    /// The recording, if it's on the phone.
    func file(for remote: URL) -> URL? {
        let file = self.file(remote)
        return FileManager.default.fileExists(atPath: file.path) ? file : nil
    }

    /// Gets a recording ahead of time. When that fails, it's streamed instead.
    func fetch(_ remote: URL) {
        guard file(for: remote) == nil, fetching.insert(remote).inserted else { return }
        Task {
            var request = URLRequest(url: remote)
            request.allowsConstrainedNetworkAccess = false   // not in Low Data Mode
            if let (data, response) = try? await URLSession.shared.data(for: request),
               (response as? HTTPURLResponse)?.statusCode == 200 {
                try? folder.write(data, to: file(remote))
            }
            fetching.remove(remote)
        }
    }

    func removeAll() { folder.removeAll() }

    private func file(_ remote: URL) -> URL { folder.file(for: remote.absoluteString, type: "mp3") }

    @concurrent private static func removeOld(in folder: CacheFolder) async {
        folder.removeFiles(olderThan: 30 * 86_400)
    }
}
