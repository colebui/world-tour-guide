import Foundation

/// Talks to the backend `itineraryChat` function (functions/src/chat.ts): sends the conversation
/// plus trip context and streams the planner's reply back as text deltas (Server-Sent Events).
/// The Anthropic key never leaves the backend.
struct ItineraryChatService {
    struct Turn: Encodable {
        let role: String      // "user" | "assistant"
        let content: String
    }

    /// What the planner knows about the trip. Places are the real Google results the app already
    /// loaded for Explore, so the plan is built from places near the traveler.
    struct Context {
        var city: String?
        var interests: [Interest]
        var places: [Suggestion]
    }

    enum ChatError: Error, Equatable {
        /// 402: free trial used up, or the planner is subscribers-only (server's CHAT_REQUIRES_SUBSCRIPTION).
        case needsSubscription
        /// 429: rate limit or today's chat cap. Carries the server's friendly message.
        case limited(String)
        case unauthorized
        case failed
    }

    /// The chat function's URL, derived from the streaming guide URL in Secrets.swift so no new
    /// secret is needed. Works for both Cloud Functions URL styles:
    ///   https://streamplacecontent-<hash>-uc.a.run.app      → https://itinerarychat-<hash>-uc.a.run.app
    ///   https://<region>-<project>.cloudfunctions.net/streamPlaceContent → …/itineraryChat
    static var endpoint: URL? {
        let url = Secrets.backendStreamURL
            .replacingOccurrences(of: "streamPlaceContent", with: "itineraryChat")
            .replacingOccurrences(of: "streamplacecontent", with: "itinerarychat")
        return URL(string: url)
    }

    func stream(turns: [Turn], context: Context) -> AsyncThrowingStream<String, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    guard let url = Self.endpoint else { throw ChatError.failed }
                    var request = URLRequest(url: url)
                    request.httpMethod = "POST"
                    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    request.timeoutInterval = 90
                    for (k, v) in await BackendAuth.headers() { request.setValue(v, forHTTPHeaderField: k) }
                    request.httpBody = try JSONSerialization.data(withJSONObject: payload(turns: turns, context: context))

                    let (bytes, response) = try await URLSession.shared.bytes(for: request)
                    guard let http = response as? HTTPURLResponse else { throw ChatError.failed }
                    guard http.statusCode == 200 else {
                        throw await Self.error(status: http.statusCode, body: bytes)
                    }
                    for try await line in bytes.lines {
                        guard line.hasPrefix("data:") else { continue }
                        let json = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                        guard let data = json.data(using: .utf8),
                              let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                              let type = event["type"] as? String
                        else { continue }
                        switch type {
                        case "delta":
                            if let text = event["text"] as? String { continuation.yield(text) }
                        case "done":
                            continuation.finish()
                            return
                        case "error":
                            throw ChatError.failed
                        default:
                            break
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func payload(turns: [Turn], context: Context) -> [String: Any] {
        [
            "messages": turns.map { ["role": $0.role, "content": $0.content] },
            "city": context.city ?? "",
            "interests": context.interests.map(\.rawValue),
            "places": context.places.prefix(40).map { s -> [String: Any] in
                var p: [String: Any] = ["name": s.place.name]
                if let kind = s.kindLabel { p["kind"] = kind }
                if let rating = s.rating { p["rating"] = rating }
                return p
            },
            "tz_offset_minutes": BackendAuth.tzOffsetMinutes,
        ]
    }

    /// Maps a non-200 reply to a ChatError, using the server's `{error, message}` body when present.
    private static func error(status: Int, body: URLSession.AsyncBytes) async -> ChatError {
        var data = Data()
        do {
            for try await byte in body {
                data.append(byte)
                if data.count > 4_096 { break }
            }
        } catch {}
        let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["message"] as? String
        switch status {
        case 401: return .unauthorized
        case 402: return .needsSubscription
        case 429: return .limited(message ?? "You're going a bit fast. Try again in a moment.")
        default: return .failed
        }
    }
}
