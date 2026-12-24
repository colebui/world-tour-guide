import Foundation

/// The guides our server already has for some places (functions/src/nearbyGuides.ts).
nonisolated struct GuidesAhead: Decodable, Sendable {
    /// Whole guides. They open at once until `includedUntil`.
    let guides: [PlaceContent]
    /// What a card shows, for guides that only the server can open: that uses up a free day, or the
    /// server wants to look for photos first.
    let previews: [Preview]
    let includedUntil: Date?

    /// How many places to ask about at a time: as many as the server sends whole guides for in one reply.
    static let mostPlaces = 20

    struct Preview: Decodable, Sendable {
        let placeId: String
        let summary: String
        let photo: PlaceContent.Photo?

        init(placeId: String, summary: String, photo: PlaceContent.Photo? = nil) {
            self.placeId = placeId
            self.summary = summary
            self.photo = photo
        }

        enum CodingKeys: String, CodingKey {
            case placeId = "place_id"
            case summary, photo
        }
    }

    init(guides: [PlaceContent] = [], previews: [Preview] = [], includedUntil: Date? = nil) {
        self.guides = guides
        self.previews = previews
        self.includedUntil = includedUntil
    }

    init(from decoder: Decoder) throws {
        let reply = try decoder.container(keyedBy: CodingKeys.self)
        // One guide this version can't read shouldn't cost all the others.
        guides = try reply.decode([Readable<PlaceContent>].self, forKey: .guides).compactMap(\.value)
        previews = try reply.decode([Readable<Preview>].self, forKey: .previews).compactMap(\.value)
        includedUntil = try reply.decodeIfPresent(String.self, forKey: .includedUntil)
            .flatMap { try? Date($0, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) }
    }

    private enum CodingKeys: String, CodingKey {
        case guides, previews
        case includedUntil = "included_until"
    }

    private struct Readable<Value: Decodable>: Decodable {
        let value: Value?
        init(from decoder: Decoder) throws { value = try? Value(from: decoder) }
    }

    /// Off the main thread: twenty guides are a lot of text.
    @concurrent static func read(_ data: Data) async throws -> GuidesAhead {
        try JSONDecoder().decode(GuidesAhead.self, from: data)
    }
}
