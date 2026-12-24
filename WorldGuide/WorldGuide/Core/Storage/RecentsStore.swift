import Foundation
import Observation
import OSLog

/// The last places someone opened, kept only on this phone and never uploaded. The file is encrypted
/// until the phone is first unlocked, because it says where someone has been looking.
@Observable
final class RecentsStore {
    private(set) var places: [Place] = []

    private static let limit = 30
    @ObservationIgnored private let file: URL?

    /// Pass nil to keep everything in memory (demo mode and tests).
    init(file: URL? = RecentsStore.defaultFile) {
        self.file = file
        guard let file, let data = try? Data(contentsOf: file) else { return }
        places = (try? JSONDecoder().decode([Place].self, from: data)) ?? []
    }

    func add(_ place: Place) {
        guard !place.isArea else { return }
        places.removeAll { $0.id == place.id }
        places.insert(place, at: 0)
        places = Array(places.prefix(Self.limit))
        write()
    }

    func remove(_ place: Place) {
        places.removeAll { $0.id == place.id }
        write()
    }

    func clear() {
        places = []
        write()
    }

    private func write() {
        guard let file else { return }
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONEncoder().encode(places)
                .write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            Logger.app.error("couldn't save recents: \(error.localizedDescription, privacy: .public)")
        }
    }

    static let defaultFile = URL.applicationSupportDirectory.appending(path: "recents.json")
}
