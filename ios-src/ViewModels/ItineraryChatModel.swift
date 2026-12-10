import Foundation
import Combine

/// The itinerary chat's conversation. Lives as long as the map screen, so closing and reopening
/// the planner keeps the chat; "New plan" clears it.
@MainActor
final class ItineraryChatModel: ObservableObject {
    struct Message: Identifiable, Equatable {
        enum Role: String { case user, assistant }
        let id = UUID()
        let role: Role
        var text: String
    }

    @Published private(set) var messages: [Message] = []
    @Published private(set) var isResponding = false
    @Published private(set) var errorText: String?
    /// Set when the server says the planner needs World Guide Plus (402).
    @Published var showPaywall = false

    private let service = ItineraryChatService()
    private var task: Task<Void, Never>?
    private var lastContext: ItineraryChatService.Context?

    /// Ideas shown before the first message.
    static let starters = [
        "Plan my whole day",
        "A 3-hour walking route",
        "Food and drinks tonight",
        "A rainy-day plan",
        "Hidden gems locals love",
    ]

    func send(_ text: String, context: ItineraryChatService.Context) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isResponding else { return }
        messages.append(Message(role: .user, text: trimmed))
        respond(context: context)
    }

    /// Re-asks the last question after an error.
    func retry() {
        guard let context = lastContext, messages.last?.role == .user, !isResponding else { return }
        respond(context: context)
    }

    func stop() {
        task?.cancel()
    }

    func reset() {
        task?.cancel()
        messages = []
        errorText = nil
        isResponding = false
    }

    private func respond(context: ItineraryChatService.Context) {
        lastContext = context
        errorText = nil
        isResponding = true
        let turns = messages.map { ItineraryChatService.Turn(role: $0.role.rawValue, content: $0.text) }
        task = Task {
            var replyID: UUID?
            defer { isResponding = false }
            do {
                for try await delta in service.stream(turns: turns, context: context) {
                    if let id = replyID, let i = messages.firstIndex(where: { $0.id == id }) {
                        messages[i].text += delta
                    } else {
                        let reply = Message(role: .assistant, text: delta)
                        replyID = reply.id
                        messages.append(reply)
                    }
                }
            } catch is CancellationError {
                // Stopped by the traveler: keep whatever arrived.
            } catch let error as ItineraryChatService.ChatError {
                dropEmptyReply(replyID)
                switch error {
                case .needsSubscription:
                    showPaywall = true
                    errorText = "The trip planner is part of World Guide Plus."
                case .limited(let message):
                    errorText = message
                case .unauthorized:
                    errorText = "Couldn't verify your session. Please try again."
                case .failed:
                    errorText = "Couldn't reach the planner. Please try again."
                }
            } catch {
                if Task.isCancelled { return }
                dropEmptyReply(replyID)
                errorText = "Couldn't reach the planner. Please try again."
            }
        }
    }

    /// A reply cut off by an error is removed, so the user's question is last and Retry re-asks cleanly.
    private func dropEmptyReply(_ id: UUID?) {
        guard let id else { return }
        messages.removeAll { $0.id == id }
    }
}
