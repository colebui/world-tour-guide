import Foundation
import Observation
import OSLog

/// The last places someone opened, for four weeks. The file never leaves this phone, not even in a
/// backup, and it's encrypted until the phone is first unlocked, because it says where someone has
/// been looking.
@Observable
final class RecentsStore {
    var places: [Place] { visits.map(\.place) }

    private nonisolated struct Visit: Codable {
        let place: Place
        let openedAt: Date
    }

    private var visits: [Visit] = []
    private static let limit = 30
    /// Google lets apps keep a place's location for 30 days.
    private static let keepFor: TimeInterval = 28 * 86_400
    @ObservationIgnored private let file: URL?

    /// Pass nil to keep everything in memory (demo mode and tests).
    init(file: URL? = RecentsStore.defaultFile, now: Date = .now) {
        self.file = file
        guard let file, let data = try? Data(contentsOf: file),
              let saved = try? JSONDecoder().decode([Visit].self, from: data) else { return }
        visits = saved.filter { now.timeIntervalSince($0.openedAt) < Self.keepFor }
        if visits.count < saved.count { write() }
    }

    func add(_ place: Place) {
        guard !place.isArea else { return }
        visits.removeAll { $0.place.id == place.id }
        visits.insert(Visit(place: place, openedAt: .now), at: 0)
        visits = Array(visits.prefix(Self.limit))
        write()
    }

    func remove(_ place: Place) {
        visits.removeAll { $0.place.id == place.id }
        write()
    }

    func clear() {
        visits = []
        write()
    }

    private func write() {
        guard var file else { return }
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            // Without ratings and addresses, which Google doesn't let apps keep.
            try JSONEncoder().encode(visits.map { Visit(place: SavedItem(place: $0.place).place, openedAt: $0.openedAt) })
                .write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try file.setResourceValues(values)
        } catch {
            Logger.app.error("couldn't save recents: \(error.localizedDescription, privacy: .public)")
        }
    }

    static let defaultFile = URL.applicationSupportDirectory.appending(path: "recents.json")
}
