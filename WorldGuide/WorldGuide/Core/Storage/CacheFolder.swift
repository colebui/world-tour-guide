import CryptoKit
import Foundation

/// A folder for things that can be fetched again. It's in Caches, which iOS may empty and never backs
/// up. File names are hashes, so they don't give away which places someone looked at.
nonisolated struct CacheFolder: Sendable {
    let url: URL

    init(_ name: String, in parent: URL = .cachesDirectory) {
        url = parent.appending(path: name, directoryHint: .isDirectory)
    }

    func file(for key: String, type: String) -> URL {
        let hash = SHA256.hash(data: Data(key.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
        return url.appending(path: "\(hash).\(type)")
    }

    /// Also works while the phone is locked, for walking alerts, once it has been unlocked since it
    /// was turned on.
    func write(_ data: Data, to file: URL) throws {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    /// Everything is fetched again after a month, because it may have been improved.
    static let shelfLife: TimeInterval = 30 * 86_400

    @concurrent func removeOld() async {
        let files = (try? FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        for file in files {
            let written = (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
            if let written, Date.now.timeIntervalSince(written) > Self.shelfLife { try? FileManager.default.removeItem(at: file) }
        }
    }

    func removeAll() { try? FileManager.default.removeItem(at: url) }
}
