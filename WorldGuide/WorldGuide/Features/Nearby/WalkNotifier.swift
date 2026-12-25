import Foundation
import OSLog
import UserNotifications

/// Shows Walk mode's alerts. These are local notifications: the phone makes them itself, so no push
/// server ever learns where someone is.
struct WalkNotifier {
    enum Action: String { case directions = "walk.directions", pause = "walk.pause", mute = "walk.mute" }

    private static let category = "walk.place"
    private static let thread = "walk.mode"
    private static let noticeID = "walk.notice"
    private static let noLocationID = "walk.no-location"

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
                UNNotificationAction(identifier: Action.mute.rawValue, title: "Don’t suggest this again", options: [],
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
        content.subtitle = alert.copy.subtitle
        content.body = alert.copy.body
        content.sound = .default
        content.categoryIdentifier = Self.category
        content.threadIdentifier = Self.thread
        content.relevanceScore = min(max(alert.worth, 0), 1)
        content.userInfo = WalkTap(record: alert.record, isExample: isExample).userInfo
        add(alert.record.id.uuidString, content, after: delay)
    }

    // MARK: - Notices about Walk mode itself

    /// Shows it now, or after `delay` unless another one takes its place before then. There's only ever one, the
    /// latest. Only the one about the missing location is apart: if iOS closes the app after it, the one about
    /// that still has to come.
    func post(_ notice: WalkNotice, after delay: TimeInterval? = nil, quietly: Bool) {
        let id = notice == .noLocation ? Self.noLocationID : Self.noticeID
        if delay != nil { center.removeDeliveredNotifications(withIdentifiers: [id]) }
        add(id, Self.content(notice, quietly: quietly), after: delay)
    }

    /// The same in the last moment before the app is closed, so it waits until iOS has it. It appears two
    /// seconds later, because iOS can drop what an app shows at the very moment it's being closed.
    func postBeforeClosing(_ notice: WalkNotice, quietly: Bool) {
        clearNoLocation()
        let isDone = DispatchSemaphore(value: 0)
        center.add(UNNotificationRequest(identifier: Self.noticeID, content: Self.content(notice, quietly: quietly),
                                         trigger: UNTimeIntervalNotificationTrigger(timeInterval: 2, repeats: false))) { @Sendable _ in
            isDone.signal()
        }
        _ = isDone.wait(timeout: .now() + 2)
    }

    func clearNotice() { clear(Self.noticeID) }
    func clearNoLocation() { clear(Self.noLocationID) }

    private func clear(_ id: String) {
        center.removePendingNotificationRequests(withIdentifiers: [id])
        center.removeDeliveredNotifications(withIdentifiers: [id])
    }

    func removeAll() {
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
    }

    private static func content(_ notice: WalkNotice, quietly: Bool) -> UNNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.body = notice.body
        if quietly { content.interruptionLevel = .passive } else { content.sound = .default }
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
