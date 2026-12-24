import Foundation
import UserNotifications

/// Shows Walk mode's alerts. These are local notifications: the phone makes them itself, so no push
/// server ever learns where someone is.
struct WalkNotifier {
    enum Action: String { case directions = "walk.directions", pause = "walk.pause", mute = "walk.mute" }

    static let category = "walk.place"
    static let thread = "walk.mode"

    private var center: UNUserNotificationCenter { .current() }

    /// Adds the buttons shown when an alert is pressed and held.
    func registerActions() {
        let place = UNNotificationCategory(
            identifier: Self.category,
            actions: [
                UNNotificationAction(identifier: Action.directions.rawValue, title: "Walk there", options: .foreground,
                                     icon: UNNotificationActionIcon(systemImageName: "figure.walk")),
                UNNotificationAction(identifier: Action.pause.rawValue, title: "Pause for an hour", options: [],
                                     icon: UNNotificationActionIcon(systemImageName: "pause.circle")),
                UNNotificationAction(identifier: Action.mute.rawValue, title: "Don't suggest this again", options: [],
                                     icon: UNNotificationActionIcon(systemImageName: "bell.slash")),
            ],
            intentIdentifiers: [])
        center.setNotificationCategories([place])
    }

    /// Asks the first time, then reports what the person chose.
    func requestPermission() async -> Bool {
        (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
    }

    func isAllowed() async -> Bool {
        switch await center.notificationSettings().authorizationStatus {
        case .authorized, .provisional, .ephemeral: return true
        default: return false
        }
    }

    func isDenied() async -> Bool { await center.notificationSettings().authorizationStatus == .denied }

    func post(_ copy: WalkCopy, record: WalkRecord, worth: Double, after delay: TimeInterval? = nil, isExample: Bool = false) {
        let content = UNMutableNotificationContent()
        content.title = copy.title
        content.body = copy.body
        content.sound = .default
        content.categoryIdentifier = Self.category
        content.threadIdentifier = Self.thread
        content.relevanceScore = min(max(worth, 0), 1)
        content.userInfo = WalkTap(record: record, isExample: isExample).userInfo
        let trigger = delay.map { UNTimeIntervalNotificationTrigger(timeInterval: $0, repeats: false) }
        center.add(UNNotificationRequest(identifier: record.id.uuidString, content: content, trigger: trigger)) { error in
            if let error { print("walk alert error: \(error)") }
        }
    }

    /// Says quietly that the timer ended the walk, so the silence that follows isn't a mystery.
    func postEnded(after hours: Int) {
        let content = UNMutableNotificationContent()
        content.title = "Walk mode is off"
        content.body = "It turned itself off after \(hours == 1 ? "an hour" : "\(hours) hours"). Open World Guide to start it again."
        content.interruptionLevel = .passive
        content.threadIdentifier = Self.thread
        center.add(UNNotificationRequest(identifier: "walk.ended", content: content, trigger: nil))
    }

    func clearEnded() { center.removeDeliveredNotifications(withIdentifiers: ["walk.ended"]) }
}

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
