import Foundation

/// What an alert needs to remember to open the right guide, stored inside the notification.
nonisolated struct WalkTap: Codable, Equatable, Sendable {
    var record: WalkRecord
    var isExample: Bool

    var userInfo: [String: Any] {
        guard let data = try? JSONEncoder().encode(self) else { return [:] }
        return ["walk": String(decoding: data, as: UTF8.self)]
    }

    init(record: WalkRecord, isExample: Bool) {
        self.record = record
        self.isExample = isExample
    }

    init?(userInfo: [AnyHashable: Any]) {
        guard let text = userInfo["walk"] as? String,
              let tap = try? JSONDecoder().decode(WalkTap.self, from: Data(text.utf8)) else { return nil }
        self = tap
    }
}
