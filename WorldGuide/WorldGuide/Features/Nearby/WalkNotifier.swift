import Foundation
import OSLog
import UserNotifications

/// Shows Walk mode's alerts. These are local notifications: the phone makes them itself, so no push
/// server ever learns where someone is.
struct WalkNotifier {
    enum Action: String { case directions = "walk.directions", pause = "walk.pause", mute = "walk.mute" }

    private static let category = "walk.place"
    private static let thread = "walk.mode"
    private static let endedID = "walk.ended"
    private static let stoppedID = "walk.stopped"

    private var center: UNUserNotificationCenter { .current() }

    /// Adds the buttons shown when an alert is pressed and held.
    func registerActions() {
        center.setNotificationCategories([UNNotificationCategory(
            identifier: Self.category,
            actions: [
                UNNotificationAction(identifier: Action.directions.rawValue, title: "Walk there", options: .foreground,
                                     icon: UNNotificationActionIcon(systemImageName: "figure.walk")),
                UNNotificationAction(identifier: Action.pause.rawValue, title: "Pause for an hour", options: [],
                                     icon: UNNotificationActionIcon(systemImageName: "pause.circle")),
                UNNotificationAction(identifier: Action.mute.rawValue, title: "Don't suggest this again", options: [],
                                     icon: UNNotificationActionIcon(systemImageName: "bell.slash")),
            ],
            intentIdentifiers: [])])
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

    func post(_ alert: WalkSession.Alert, after delay: TimeInterval? = nil, isExample: Bool = false) {
        let content = UNMutableNotificationContent()
        content.title = alert.copy.title
        content.body = alert.copy.body
        content.sound = .default
        content.categoryIdentifier = Self.category
        content.threadIdentifier = Self.thread
        content.relevanceScore = min(max(alert.worth, 0), 1)
        content.userInfo = WalkTap(record: alert.record, isExample: isExample).userInfo
        add(alert.record.id.uuidString, content, after: delay)
    }

    // MARK: - Notices about Walk mode itself, which arrive without a sound

    /// Says that the timer ended the walk, so the silence that follows isn't a mystery.
    func postEnded(after hours: Int) {
        add(Self.endedID, Self.notice("Walk mode is off",
                                      "It turned itself off after \(hours == 1 ? "an hour" : "\(hours) hours"). Open World Guide to start it again."))
    }

    /// Replaces the last one, so it only ever shows when Walk mode hasn't moved it for `delay`.
    func scheduleStoppedNotice(in delay: TimeInterval) {
        center.removeDeliveredNotifications(withIdentifiers: [Self.stoppedID])
        add(Self.stoppedID, Self.notice("Walk mode stopped", "Your iPhone closed World Guide in the background. Open it to carry on."),
            after: delay)
    }

    func cancelStoppedNotice() {
        center.removePendingNotificationRequests(withIdentifiers: [Self.stoppedID])
        center.removeDeliveredNotifications(withIdentifiers: [Self.stoppedID])
    }

    func clearNotices() { center.removeDeliveredNotifications(withIdentifiers: [Self.endedID, Self.stoppedID]) }

    func removeAll() {
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
    }

    private static func notice(_ title: String, _ body: String) -> UNMutableNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.interruptionLevel = .passive
        content.threadIdentifier = thread
        return content
    }

    private func add(_ id: String, _ content: UNNotificationContent, after delay: TimeInterval? = nil) {
        let trigger = delay.map { UNTimeIntervalNotificationTrigger(timeInterval: $0, repeats: false) }
        center.add(UNNotificationRequest(identifier: id, content: content, trigger: trigger)) { error in
            if let error { Logger.app.error("walk mode notification: \(error.localizedDescription, privacy: .public)") }
        }
    }
}
