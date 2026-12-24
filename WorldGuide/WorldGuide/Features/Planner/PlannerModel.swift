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

    @ObservationIgnored private let source: any PlannerSource
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var lastTrip: PlannerTrip?
    /// Goes up with every new conversation, so a late reply can't land in the next one.
    @ObservationIgnored private var conversation = 0

    static let starters = [
        ("Plan my whole day", "sun.max.fill"),
        ("A 3-hour walking route", "figure.walk"),
        ("Food and drinks tonight", "fork.knife"),
        ("Something for a rainy day", "umbrella.fill"),
        ("Hidden gems locals love", "sparkle.magnifyingglass"),
    ]

    init(source: any PlannerSource) { self.source = source }

    func ask(_ question: String, about trip: PlannerTrip) {
        let question = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !question.isEmpty, !isReplying else { return }
        messages.append(Message(role: .user, text: question))
        reply(about: trip)
    }

    /// Asks the last question again after something went wrong.
    func retry() {
        guard let lastTrip, messages.last?.role == .user, !isReplying else { return }
        reply(about: lastTrip)
    }

    /// Stops the reply and keeps what already arrived.
    func stop() { task?.cancel() }

    func reset() {
        task?.cancel()
        conversation += 1
        messages = []
        failure = nil
        isReplying = false
    }

    private func reply(about trip: PlannerTrip) {
        lastTrip = trip
        failure = nil
        isReplying = true
        let turns = messages.map { PlannerTurn(role: $0.role, text: $0.text) }
        let conversation = conversation
        task = Task {
            var answer = Message(role: .assistant, text: "")
            var problem: PlannerFailure?
            do {
                for try await piece in source.reply(to: turns, about: trip) {
                    guard conversation == self.conversation else { return }
                    answer.text += piece
                    show(answer)
                }
            } catch {
                if !Task.isCancelled { problem = error as? PlannerFailure ?? .unavailable }
            }
            guard conversation == self.conversation else { return }
            isReplying = false
            failure = problem
            if problem != nil {
                // Drop a reply that was cut off, so the question is last and can be asked again.
                messages.removeAll { $0.id == answer.id }
            } else if !answer.text.isEmpty {
                answer.places = Self.places(namedIn: answer.text, from: trip.places)
                show(answer)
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
