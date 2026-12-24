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
        case unauthorized, freeLimitReached, limited(ServerLimit), unknownPlace, badResponse

        /// What an error reply means, from its status and the `error` in its body.
        init(status: Int, code: String?) {
            if let limit = ServerLimit(status: status, code: code) { self = .limited(limit); return }
            switch (status, code) {
            case (401, _): self = .unauthorized
            case (402, _): self = .freeLimitReached
            case (404, "unknown_place"): self = .unknownPlace
            default: self = .badResponse
            }
        }
    }

    func stream(for place: Place, locality: String?) -> AsyncThrowingStream<ContentEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let question = Question(place, locality: locality)
                    let (bytes, status) = try await Backend.stream("streamPlaceContent", question, timeout: 120)
                    guard status == 200 else {
                        throw ContentError(status: status, code: await Backend.errorCode(in: bytes))
                    }
                    try await Backend.notOnADeadLine {
                        for try await line in bytes.lines where line.hasPrefix("data:") {
                            if let event = try Self.event(from: Data(line.dropFirst(5).utf8)) { continuation.yield(event) }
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

    private struct Question: Encodable {
        let place_id, name, locality: String
        let types: [String]
        let lat, lng: Double?
        let tz_offset_minutes: Int

        init(_ place: Place, locality: String?) {
            place_id = place.id
            name = place.name
            types = place.types
            self.locality = locality ?? ""
            lat = place.isLocated ? place.latitude : nil
            lng = place.isLocated ? place.longitude : nil
            tz_offset_minutes = BackendAuth.tzOffsetMinutes
        }
    }

    func written(for placeIDs: [String]) async throws -> GuidesAhead {
        struct Question: Encodable { let place_ids: [String]; let tz_offset_minutes: Int }
        var request = try await Backend.request("nearbyGuides", Question(place_ids: placeIDs, tz_offset_minutes: BackendAuth.tzOffsetMinutes))
        request.allowsConstrainedNetworkAccess = false   // a head start isn't worth it in Low Data Mode
        let (data, response) = try await Backend.notOnADeadLine { try await URLSession.shared.data(for: request) }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw ContentError.badResponse }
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
