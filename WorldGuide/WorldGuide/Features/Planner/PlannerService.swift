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
}

nonisolated enum PlannerFailure: Error, Equatable {
    case needsPlus
    /// A limit was reached. The words come from the server.
    case limited(String)
    case notSignedIn, offline, unavailable

    var message: String {
        switch self {
        case .needsPlus: "The trip planner is part of World Guide Plus."
        case .limited(let message): message
        case .notSignedIn: "Couldn't check your account. Try again."
        case .offline: "You're offline. Connect to the internet to plan."
        case .unavailable: "Couldn't reach the planner. Try again."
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
                } catch let error as URLError where error.code == .notConnectedToInternet {
                    continuation.finish(throwing: PlannerFailure.offline)
                } catch {
                    continuation.finish(throwing: PlannerFailure.unavailable)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func stream(_ turns: [PlannerTurn], _ trip: PlannerTrip, _ onText: (String) -> Void) async throws {
        guard let url = Backend.url(for: "itineraryChat") else { throw PlannerFailure.unavailable }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 90
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        for (name, value) in await BackendAuth.headers() { request.setValue(value, forHTTPHeaderField: name) }
        request.httpBody = try JSONEncoder().encode(Body(turns: turns, trip: trip, offset: BackendAuth.tzOffsetMinutes))

        let (bytes, response) = try await URLSession.shared.bytes(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { throw await Self.failure(status: status, body: bytes) }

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

    private static func failure(status: Int, body: URLSession.AsyncBytes) async -> PlannerFailure {
        switch status {
        case 401: return .notSignedIn
        case 402: return .needsPlus
        case 429:
            var data = Data()
            do { for try await byte in body.prefix(4_096) { data.append(byte) } } catch {}
            let message = (try? JSONDecoder().decode(Refusal.self, from: data))?.message
            return .limited(message ?? "You're going a bit fast. Try again in a moment.")
        default: return .unavailable
        }
    }

    // MARK: - Wire format

    private nonisolated struct Event: Decodable { let type: String; let text: String? }
    private nonisolated struct Refusal: Decodable { let message: String? }

    private nonisolated struct Body: Encodable {
        struct Turn: Encodable { let role: String; let content: String }
        struct Spot: Encodable { let name: String; let kind: String; let rating: Double?; let saved: Bool? }

        let messages: [Turn]
        let city: String
        let interests: [String]
        let places: [Spot]
        let tz_offset_minutes: Int

        init(turns: [PlannerTurn], trip: PlannerTrip, offset: Int) {
            messages = turns.map { Turn(role: $0.role.rawValue, content: $0.text) }
            city = trip.city ?? ""
            interests = trip.interests.map(\.rawValue)
            places = trip.places.prefix(40).map {
                Spot(name: $0.name, kind: $0.kindLabel, rating: $0.rating, saved: trip.savedIDs.contains($0.id) ? true : nil)
            }
            tz_offset_minutes = offset
        }
    }
}
