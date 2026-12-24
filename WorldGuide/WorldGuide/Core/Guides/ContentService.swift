import CoreLocation
import Foundation

/// Something new about a guide, from the streaming endpoint.
enum ContentEvent {
    /// Photos can come before the first words.
    case photos([PlaceContent.Photo])
    /// The text so far, again and again while it's being written.
    case partial(PartialPlaceContent)
    /// The narration's first sentences can be played.
    case opening(Opening)
    /// All of the text. Comes again when photos or the narration were added to it.
    case complete(PlaceContent)
}

/// Asks our backend for guides. A guide someone opened before comes back in one piece. A new one
/// arrives while it's being written. The keys for the AI services never leave the backend.
struct ContentService {
    enum ContentError: Error, Equatable {
        case unauthorized, freeLimitReached, limited(ServerLimit), badResponse

        /// What an error reply means, from its status and the `error` in its body.
        init(status: Int, code: String?) {
            if let limit = ServerLimit(status: status, code: code) { self = .limited(limit); return }
            switch status {
            case 401: self = .unauthorized
            case 402: self = .freeLimitReached
            default: self = .badResponse
            }
        }
    }

    func stream(for place: Place, locality: String?) -> AsyncThrowingStream<ContentEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let (bytes, response) = try await URLSession.shared.bytes(for: request(for: place, locality: locality))
                    guard let status = (response as? HTTPURLResponse)?.statusCode else { throw ContentError.badResponse }
                    guard status == 200 else {
                        throw ContentError(status: status, code: await Backend.errorCode(in: bytes))
                    }
                    for try await line in bytes.lines where line.hasPrefix("data:") {
                        if let event = try Self.event(from: Data(line.dropFirst(5).utf8)) { continuation.yield(event) }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func request(for place: Place, locality: String?) async throws -> URLRequest {
        var body: [String: Any] = [
            "place_id": place.id,
            "name": place.name,
            "types": place.types,
            "locality": locality ?? "",
            "tz_offset_minutes": BackendAuth.tzOffsetMinutes,
        ]
        if place.isLocated {
            body["lat"] = place.latitude
            body["lng"] = place.longitude
        }
        var request = try await Backend.request("streamPlaceContent", body: body)
        request.timeoutInterval = 120
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        return request
    }

    func written(for placeIDs: [String]) async throws -> GuidesAhead {
        var request = try await Backend.request("nearbyGuides", body: [
            "place_ids": placeIDs, "tz_offset_minutes": BackendAuth.tzOffsetMinutes,
        ])
        request.allowsConstrainedNetworkAccess = false   // a head start isn't worth it in Low Data Mode
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw ContentError.badResponse }
        guard status == 200 else { throw ContentError(status: status, code: Backend.errorCode(in: data)) }
        return try await GuidesAhead.read(data)
    }

    /// One line of the stream. Nil for an event this version doesn't know.
    static func event(from json: Data) throws -> ContentEvent? {
        struct Kind: Decodable { let type: String }
        struct Photos: Decodable { let photos: [PlaceContent.Photo] }
        struct Partial: Decodable { let content: PartialPlaceContent }
        struct Audio: Decodable { let audio_intro_url: String; let audio_intro_ms: Int }
        struct Complete: Decodable { let content: PlaceContent }

        let decoder = JSONDecoder()
        switch (try? decoder.decode(Kind.self, from: json))?.type {
        case "photos": return (try? decoder.decode(Photos.self, from: json)).map { .photos($0.photos) }
        case "partial": return (try? decoder.decode(Partial.self, from: json)).map { .partial($0.content) }
        case "audio":
            let audio = try? decoder.decode(Audio.self, from: json)
            return Opening(address: audio?.audio_intro_url, milliseconds: audio?.audio_intro_ms).map { .opening($0) }
        case "complete": return .complete(try decoder.decode(Complete.self, from: json).content)
        case "error": throw ContentError.badResponse
        default: return nil
        }
    }
}
