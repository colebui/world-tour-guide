import Foundation

/// One message in the conversation sent to the planner.
nonisolated struct PlannerTurn: Sendable, Equatable {
    enum Role: String, Sendable { case user, assistant }
    let role: Role
    let text: String
}

/// What the planner knows about the trip. The places are real ones the app already loaded, so a
/// plan is built from what's actually nearby.
nonisolated struct PlannerTrip: Sendable {
    var city: String?
    var interests: [Interest]
    var places: [Place]
    /// Which of those places the person saved. The planner tries to include them.
    var savedIDs: Set<String> = []
    /// What's on nearby, soonest first.
    var events: [LocalEvent] = []
}

nonisolated enum PlannerFailure: Error, Equatable {
    case needsPlus, limited(ServerLimit), notSignedIn, offline, unavailable

    /// What the server's refusal means.
    init(status: Int, code: String?) {
        switch status {
        case 401: self = .notSignedIn
        case 402: self = .needsPlus
        default: self = ServerLimit(status: status, code: code).map(Self.limited) ?? .unavailable
        }
    }

    var message: String {
        switch self {
        case .needsPlus: "The trip planner is part of World Guide Plus."
        case .limited(let limit): limit.message
        case .notSignedIn: "Couldn’t check your account. Try again."
        case .offline: "You’re offline. Connect to the internet to plan."
        case .unavailable: "Couldn’t reach the planner. Try again."
        }
    }
}

/// Where replies come from. The app uses the backend; demo mode and tests use made-up replies.
protocol PlannerSource {
    /// The reply, a few words at a time. Fails with a `PlannerFailure`.
    func reply(to turns: [PlannerTurn], about trip: PlannerTrip) -> AsyncThrowingStream<String, Error>
}

/// The backend's `itineraryChat` (functions/src/chat.ts), which answers as Server-Sent Events.
struct PlannerService: PlannerSource {
    func reply(to turns: [PlannerTurn], about trip: PlannerTrip) -> AsyncThrowingStream<String, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    try await stream(turns, trip) { continuation.yield($0) }
                    continuation.finish()
                } catch let error as PlannerFailure {
                    continuation.finish(throwing: error)
                } catch let error as URLError where [.notConnectedToInternet, .dataNotAllowed].contains(error.code) {
                    continuation.finish(throwing: PlannerFailure.offline)
                } catch {
                    continuation.finish(throwing: PlannerFailure.unavailable)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func stream(_ turns: [PlannerTurn], _ trip: PlannerTrip, _ onText: (String) -> Void) async throws {
        let question = Body(turns: turns, trip: trip, offset: BackendAuth.tzOffsetMinutes)
        let (bytes, status) = try await Backend.stream("itineraryChat", question, timeout: 90)
        guard status == 200 else {
            throw PlannerFailure(status: status, code: await Backend.errorCode(in: bytes))
        }

        try await Backend.notOnADeadLine {
            for try await line in bytes.lines where line.hasPrefix("data:") {
                guard let event = try? JSONDecoder().decode(Event.self, from: Data(line.dropFirst(5).utf8)) else { continue }
                switch event.type {
                case "delta": onText(event.text ?? "")
                case "done": return
                case "error": throw PlannerFailure.unavailable
                default: break
                }
            }
        }
    }

    // MARK: - Wire format

    private nonisolated struct Event: Decodable { let type: String; let text: String? }

    private nonisolated struct Body: Encodable {
        struct Turn: Encodable { let role: String; let content: String }
        struct Spot: Encodable { let name: String; let kind: String; let rating: Double?; let saved: Bool? }
        struct Happening: Encodable { let title: String; let place: String; let when: String }

        let messages: [Turn]
        let city: String
        let interests: [String]
        let places: [Spot]
        let events: [Happening]
        let tz_offset_minutes: Int
        let uses_24_hour_clock = Locale.current.uses24HourClock

        init(turns: [PlannerTurn], trip: PlannerTrip, offset: Int) {
            messages = turns.map { Turn(role: $0.role.rawValue, content: $0.text) }
            city = trip.city ?? ""
            interests = trip.interests.map(\.rawValue)
            places = trip.places.prefix(40).map {
                Spot(name: $0.name, kind: $0.kindLabel, rating: $0.rating, saved: trip.savedIDs.contains($0.id) ? true : nil)
            }
            events = trip.events.prefix(15).map { Happening(title: $0.title, place: $0.place.name, when: $0.summary(isSoonest: true)) }
            tz_offset_minutes = offset
        }
    }
}
