import Foundation
import OSLog

/// Guides kept on this phone, so a place opens at once, also without a connection. One small file each.
///
/// They hold what our own server wrote. Google's name and address for the place aren't in them: its
/// terms don't allow keeping those.
actor GuideShelf {
    nonisolated struct Item: Codable, Sendable {
        let content: PlaceContent
        let savedAt: Date
        /// Until when it opens without asking the server, for a guide that came ahead of the tap. Nil
        /// once it has been opened: from then on it stays open.
        var openUntil: Date?

        var isOpen: Bool { openUntil.map { $0 > .now } ?? true }
    }

    /// After a month a guide is fetched again, because it may have been improved.
    private static let shelfLife: TimeInterval = 30 * 86_400

    private let folder: CacheFolder?

    /// Pass nil to keep nothing, for demo mode and tests.
    init(folder: CacheFolder?) { self.folder = folder }

    func items(for placeIDs: [String]) -> [String: Item] {
        guard let folder else { return [:] }
        var items: [String: Item] = [:]
        for id in placeIDs {
            guard let data = try? Data(contentsOf: folder.file(for: id, type: "json")),
                  let item = try? JSONDecoder().decode(Item.self, from: data),
                  Date.now.timeIntervalSince(item.savedAt) < Self.shelfLife else { continue }
            items[id] = item
        }
        return items
    }

    func put(_ items: [String: Item]) {
        guard let folder else { return }
        do {
            for (id, item) in items { try folder.write(JSONEncoder().encode(item), to: folder.file(for: id, type: "json")) }
        } catch {
            Logger.app.error("couldn't keep a guide: \(error.localizedDescription, privacy: .public)")
        }
    }

    func removeOld() { folder?.removeFiles(olderThan: Self.shelfLife) }

    func removeAll() { folder?.removeAll() }
}
