import Foundation

/// Tour-guide content for a place, as returned by the backend.
/// Mirrors `GuideText` in functions/src/guideText.ts. Optional sections are
/// nil when the place didn't warrant them. The backend also sends Google's name for the place, which
/// isn't read here: guides are kept on the phone, and Google's terms don't allow keeping its names.
nonisolated struct PlaceContent: Codable, Identifiable, Sendable {
    var id: String { placeId }

    let placeId: String
    let tone: String?
    let summary: String
    let tourGuideIntro: String
    let notificationBlurb: String?
    let notifyWorthy: Bool?
    let richnessScore: Int?
    let tags: [String]?

    // Optional rich sections
    let history: String?
    let funFacts: [String]?
    let stories: [Story]?
    /// Movies, shows, games, songs, memes and trends.
    let popCulture: [String]?
    /// The web page behind each of those lines. nil for what the writer knew by itself.
    var popCultureSources: [String?]?
    let details: [Detail]?
    let significance: String?
    let visitingTips: [String]?

    let confidence: String?
    let photoQueries: [String]?
    let photos: [Photo]?
    /// The whole narration.
    let audioURL: String?
    let tier: String?
    /// The first sentences on their own, and how long they take. See `Opening`.
    var audioIntroURL: String?
    var audioIntroMs: Int?

    /// False while the server may still find photos, or add the narration.
    var isFinished: Bool { audioURL != nil && photos?.isEmpty == false }

    struct Story: Codable, Hashable, Sendable {
        let title: String
        let body: String
    }

    struct Detail: Codable, Hashable, Sendable {
        let heading: String
        let body: String
    }

    struct Photo: Codable, Hashable, Identifiable, Sendable {
        var id: String { url }
        let url: String
        let source: String?
        let attribution: String?
        let license: String?
    }

    enum CodingKeys: String, CodingKey {
        case placeId = "place_id"
        case tone, summary
        case tourGuideIntro = "tour_guide_intro"
        case notificationBlurb = "notification_blurb"
        case notifyWorthy = "notify_worthy"
        case richnessScore = "richness_score"
        case tags, history
        case funFacts = "fun_facts"
        case popCulture = "pop_culture"
        case popCultureSources = "pop_culture_sources"
        case stories, details, significance
        case visitingTips = "visiting_tips"
        case confidence
        case photoQueries = "photo_queries"
        case photos
        case audioURL = "audio_url"
        case tier
        case audioIntroURL = "audio_intro_url"
        case audioIntroMs = "audio_intro_ms"
    }

    var opening: Opening? {
        audioIntroURL == audioURL ? nil : Opening(address: audioIntroURL, milliseconds: audioIntroMs)
    }
}

/// The first sentences of a narration as a recording of their own. It's small, so it can be on the
/// phone before anyone taps Listen, and a new guide has it long before the rest is spoken. The whole
/// narration goes on where it ends.
nonisolated struct Opening: Equatable, Sendable {
    let url: URL
    let seconds: TimeInterval
}

nonisolated extension Opening {
    init?(address: String?, milliseconds: Int?) {
        guard let url = address.flatMap(URL.init(string:)), url.scheme == "https", let milliseconds, milliseconds > 0 else { return nil }
        self.init(url: url, seconds: Double(milliseconds) / 1_000)
    }
}

extension PartialPlaceContent {
    /// The guide in the order it's narrated (see `toChapter` in functions/src/guideText.ts).
    /// The player shows these as its transcript.
    var chapters: [(title: String, body: String)] {
        var chapters: [(title: String, body: String)] = []
        func add(_ title: String, _ body: String?) {
            if let body, !body.isEmpty { chapters.append((title, body)) }
        }
        add("Welcome", tourGuideIntro)
        add("A bit of history", history)
        add("Why it matters", significance)
        for story in stories ?? [] { add(story.first ?? "A story", story.second) }
        add("Pop culture", popCulture?.joined(separator: "\n\n"))
        add("Fun facts", funFacts?.joined(separator: "\n\n"))
        for detail in details ?? [] { add(detail.first ?? "Look closer", detail.second) }
        add("Tips for visiting", visitingTips?.joined(separator: "\n\n"))
        return chapters
    }

    /// The whole guide as one text, for the iPhone's own voice when there's no recording.
    var script: String {
        chapters.enumerated()
            .map { $0.offset == 0 ? $0.element.body : "\($0.element.title). \($0.element.body)" }
            .joined(separator: "\n\n")
    }
}

/// All-optional mirror of PlaceContent for rendering mid-stream snapshots. Decoding is
/// defensive: a missing or half-formed field is simply nil, never a thrown error, so a
/// partial JSON snapshot always renders whatever is present so far.
nonisolated struct PartialPlaceContent: Sendable {
    var tone: String?
    var summary: String?
    var tourGuideIntro: String?
    var history: String?
    var funFacts: [String]?
    var stories: [PartialPair]?
    var popCulture: [String]?
    var popCultureSources: [String?]?
    var details: [PartialPair]?
    var significance: String?
    var visitingTips: [String]?
    var photos: [PlaceContent.Photo]?
    var audioURL: String?
    var tier: String?

    /// A story (title/body) or detail (heading/body) whose parts may not have streamed in yet.
    struct PartialPair: Hashable, Sendable {
        var first: String?    // title / heading
        var second: String?   // body
    }
}

nonisolated extension PartialPlaceContent: Decodable {
    enum CodingKeys: String, CodingKey {
        case tone, summary
        case tourGuideIntro = "tour_guide_intro"
        case history
        case funFacts = "fun_facts"
        case popCulture = "pop_culture"
        case popCultureSources = "pop_culture_sources"
        case stories, details, significance
        case visitingTips = "visiting_tips"
        case photos
        case audioURL = "audio_url"
        case tier
    }
    enum PairKeys: String, CodingKey { case title, heading, body }

    init(from decoder: Decoder) throws {
        let c = try? decoder.container(keyedBy: CodingKeys.self)
        guard let c else { return }
        tone = try? c.decodeIfPresent(String.self, forKey: .tone)
        summary = try? c.decodeIfPresent(String.self, forKey: .summary)
        tourGuideIntro = try? c.decodeIfPresent(String.self, forKey: .tourGuideIntro)
        history = try? c.decodeIfPresent(String.self, forKey: .history)
        funFacts = (try? c.decodeIfPresent([String].self, forKey: .funFacts)) ?? nil
        popCulture = (try? c.decodeIfPresent([String].self, forKey: .popCulture)) ?? nil
        popCultureSources = (try? c.decodeIfPresent([String?].self, forKey: .popCultureSources)) ?? nil
        significance = try? c.decodeIfPresent(String.self, forKey: .significance)
        visitingTips = (try? c.decodeIfPresent([String].self, forKey: .visitingTips)) ?? nil
        photos = (try? c.decodeIfPresent([PlaceContent.Photo].self, forKey: .photos)) ?? nil
        audioURL = try? c.decodeIfPresent(String.self, forKey: .audioURL)
        tier = try? c.decodeIfPresent(String.self, forKey: .tier)
        stories = Self.decodePairs(in: c, key: .stories, firstKey: .title)
        details = Self.decodePairs(in: c, key: .details, firstKey: .heading)
    }

    private static func decodePairs(in c: KeyedDecodingContainer<CodingKeys>,
                                    key: CodingKeys, firstKey: PairKeys) -> [PartialPair]? {
        guard var arr = try? c.nestedUnkeyedContainer(forKey: key) else { return nil }
        var pairs: [PartialPair] = []
        while !arr.isAtEnd {
            guard let obj = try? arr.nestedContainer(keyedBy: PairKeys.self) else { break }
            let first = try? obj.decodeIfPresent(String.self, forKey: firstKey)
            let second = try? obj.decodeIfPresent(String.self, forKey: .body)
            pairs.append(PartialPair(first: first ?? nil, second: second ?? nil))
        }
        return pairs
    }

    /// Build a fully-populated partial from the final strict doc (one rendering path).
    init(from full: PlaceContent) {
        tone = full.tone
        summary = full.summary
        tourGuideIntro = full.tourGuideIntro
        history = full.history
        funFacts = full.funFacts
        popCulture = full.popCulture
        popCultureSources = full.popCultureSources
        stories = full.stories?.map { .init(first: $0.title, second: $0.body) }
        details = full.details?.map { .init(first: $0.heading, second: $0.body) }
        significance = full.significance
        visitingTips = full.visitingTips
        photos = full.photos
        audioURL = full.audioURL
        tier = full.tier
    }
}
