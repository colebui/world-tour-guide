import Foundation
import Observation

/// The trip planner's conversation. It lives as long as the app is open, so leaving and coming back
/// keeps the plan.
@Observable
final class PlannerModel {
    struct Message: Identifiable, Equatable {
        let id = UUID()
        let role: PlannerTurn.Role
        var text: String
        /// Places we know that a finished reply mentions, in the order it mentions them.
        var places: [Place] = []
    }

    private(set) var messages: [Message] = []
    private(set) var isReplying = false
    private(set) var failure: PlannerFailure?
    /// The city of the last question, like "Lisbon, Portugal".
    private(set) var city: String?
    /// Places the plan should be about, such as a saved list. Empty for a plan around town.
    var subject: [Place] = []

    @ObservationIgnored private let source: any PlannerSource
    @ObservationIgnored private var task: Task<Void, Never>?
    /// So that a look at Notification Center or another app doesn't lose the plan that's being written.
    @ObservationIgnored private let timeToReply = BackgroundTime("Write a plan")
    /// Gathers what the last question is about. Kept for asking it again.
    @ObservationIgnored private var makeTrip: (() async -> PlannerTrip)?
    /// Goes up with every question and every new plan, so a late reply can't land in the wrong one.
    @ObservationIgnored private var turn = 0

    static let starters = [
        ("Plan my whole day", "sun.max.fill"),
        ("A 3-hour walking route", "figure.walk"),
        ("Food and drinks tonight", "fork.knife"),
        ("Something for a rainy day", "umbrella.fill"),
        ("Hidden gems locals love", "sparkle.magnifyingglass"),
    ]

    init(source: any PlannerSource) { self.source = source }

    /// Shows the question at once, then gathers the trip and asks the planner about it.
    func ask(_ question: String, about makeTrip: @escaping () async -> PlannerTrip) {
        let question = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !question.isEmpty, !isReplying else { return }
        Journey.log(.planAsked)
        messages.append(Message(role: .user, text: question))
        self.makeTrip = makeTrip
        reply()
    }

    /// Asks the last question again after something went wrong.
    func retry() {
        if messages.last?.role == .user, !isReplying { reply() }
    }

    /// Stops the reply and keeps what already arrived.
    func stop() {
        task?.cancel()
        isReplying = false
        timeToReply.end()
    }

    func reset() {
        task?.cancel()
        turn += 1
        messages = []
        failure = nil
        isReplying = false
        timeToReply.end()
        city = nil
        subject = []
        makeTrip = nil
    }

    private func reply() {
        guard let makeTrip else { return }
        failure = nil
        isReplying = true
        timeToReply.begin()
        turn += 1
        let turn = turn
        let conversation = messages.map { PlannerTurn(role: $0.role, text: $0.text) }
        task = Task {
            let trip = await makeTrip()
            guard !Task.isCancelled, turn == self.turn else { return }
            city = trip.city
            var answer = Message(role: .assistant, text: "")
            var problem: PlannerFailure?
            do {
                for try await piece in source.reply(to: conversation, about: trip) {
                    guard turn == self.turn else { return }
                    answer.text += piece
                    show(answer)
                }
            } catch {
                if !Task.isCancelled { problem = error as? PlannerFailure ?? .unavailable }
            }
            guard turn == self.turn else { return }
            isReplying = false
            timeToReply.end()
            failure = problem
            if let problem {
                Journey.log(.planFailed, problem.detail)
                // Drop a reply that was cut off, so the question is last and can be asked again.
                messages.removeAll { $0.id == answer.id }
            } else if !answer.text.isEmpty {
                answer.places = Self.places(namedIn: answer.text, from: trip.places + trip.events.map(\.place))
                show(answer)
                Journey.log(.planAnswered)
            }
        }
    }

    private func show(_ message: Message) {
        if let index = messages.firstIndex(where: { $0.id == message.id }) {
            messages[index] = message
        } else {
            messages.append(message)
        }
    }

    /// The known places a text names, in the order it names them. When one name sits inside another
    /// ("Pantheon" in "Pantheon Café"), only the longer one counts.
    nonisolated static func places(namedIn text: String, from known: [Place]) -> [Place] {
        let text = fold(text)
        var matches: [(place: Place, range: Range<String.Index>)] = []
        for place in known where !matches.contains(where: { $0.place == place }) {
            let name = fold(place.name)
            guard name.count > 3, let range = text.range(of: name) else { continue }
            matches.append((place, range))
        }
        matches.sort { a, b in
            a.range.lowerBound == b.range.lowerBound ? a.range.upperBound > b.range.upperBound
                                                    : a.range.lowerBound < b.range.lowerBound
        }
        var found: [(place: Place, range: Range<String.Index>)] = []
        for match in matches where !(found.last.map { $0.range.upperBound >= match.range.upperBound } ?? false) {
            found.append(match)
        }
        return found.map(\.place)
    }

    private nonisolated static func fold(_ text: String) -> String {
        text.replacingOccurrences(of: "*", with: "")
            .replacingOccurrences(of: "’", with: "'")
            .folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
    }
}
