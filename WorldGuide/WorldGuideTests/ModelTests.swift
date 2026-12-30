import CoreLocation
import Foundation
import Testing
@testable import WorldGuide

struct PlaceTests {
    @Test func placesAreTheSameWhenTheirIDsMatch() {
        #expect(makePlace("A", id: "1") == makePlace("B", id: "1"))
        #expect(makePlace("A", id: "1") != makePlace("A", id: "2"))
    }

    @Test func aFewPerfectVotesDoNotBeatThousandsOfGoodOnes() {
        let tiny = makePlace("Tiny", rating: 5, count: 4)
        let famous = makePlace("Famous", rating: 4.6, count: 20_000)
        #expect(famous.score > tiny.score)
        #expect(makePlace("Unrated").score < tiny.score)
    }

    @Test func theMostTourWorthyTypeWins() {
        #expect(PlaceCategory(types: ["restaurant", "historical_landmark"]) == .landmark)
        #expect(PlaceCategory(types: ["cafe", "food"]) == .coffee)
        #expect(PlaceCategory(types: ["dentist"]) == .other)
    }

    @Test func citiesAreAreas() {
        #expect(makePlace("Lisbon", types: ["locality", "political"]).isArea)
        #expect(!makePlace("Tile Museum").isArea)
    }

    @Test func googlesWordingIsPreferred() {
        var place = makePlace("Bar", types: ["bar"])
        #expect(place.kindLabel == "Bar")
        place.kind = "Wine bar"
        #expect(place.kindLabel == "Wine bar")
    }

    @Test func sharedLinksOpenInAppleMaps() {
        let link = makePlace("Café & Co").mapsLink
        #expect(link.host() == "maps.apple.com")
        #expect(URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems?.first?.value == "Café & Co")
    }
}

struct WordingTests {
    @Test func distancesReadLikeOnARoadSign() {
        let us = Locale(identifier: "en_US")
        #expect(DistanceText.short(100, locale: us) == "350 ft")
        #expect(DistanceText.short(950, locale: us) == "0.6 mi", "iOS alone says 0.59")
        #expect(DistanceText.short(1_600, locale: us) == "1 mi")
        #expect(DistanceText.short(2_400, locale: us) == "1.5 mi")
        #expect(DistanceText.short(100, locale: Locale(identifier: "de_DE")) == "100 m")
        #expect(DistanceText.long(100, locale: us) == "350 feet")
    }

    @Test(arguments: [
        ("Lisboa, Portugal", "PT", "Europe/Lisbon", "Lisbon, Portugal"),
        ("København V, Denmark", "DK", "Europe/Copenhagen", "Copenhagen, Denmark"),
        ("Prague 2, Czechia", "CZ", "Europe/Prague", "Prague, Czechia"),
        ("Dublin 1 Ireland", "IE", "Europe/Dublin", "Dublin, Ireland"),
        ("Cork Ireland", "IE", "Europe/Dublin", "Cork, Ireland"),
        ("Porto, Portugal", "PT", "Europe/Lisbon", "Porto, Portugal"),
        ("San Francisco, CA", "US", "America/Los_Angeles", "San Francisco, CA"),
    ])
    func citiesHaveTheNameWeKnowThemBy(apple: String, region: String, zone: String, spoken: String) {
        let country = apple.components(separatedBy: " ").last
        #expect(CityName.asSpoken(apple, country: country, region: .init(region), zone: TimeZone(identifier: zone),
                                  locale: Locale(identifier: "en_US")) == spoken)
    }

    @Test func citiesAreNamedInThePhonesLanguage() {
        #expect(CityName.asSpoken("København V, Dänemark", country: "Dänemark", region: .denmark, zone: TimeZone(identifier: "Europe/Copenhagen"),
                                  locale: Locale(identifier: "de_DE")) == "Kopenhagen, Dänemark")
    }

    @Test func thePhonesClockIsKnown() {
        #expect(!Locale(identifier: "en_US").uses24HourClock)
        #expect(Locale(identifier: "pt_PT").uses24HourClock)
        #expect(Locale(identifier: "en_US@hours=h23").uses24HourClock, "someone in the US can still switch to it")
    }
}

@MainActor
struct GuideContentTests {
    @Test func aHalfWrittenGuideStillDecodes() throws {
        let json = #"{"summary":"A tower.","stories":[{"title":"The duel"}],"fun_facts":["One"],"pop_culture":["Two"],"details":"oops"}"#
        let partial = try JSONDecoder().decode(PartialPlaceContent.self, from: Data(json.utf8))
        #expect(partial.summary == "A tower.")
        #expect(partial.stories == [.init(first: "The duel", second: nil)])
        #expect(partial.popCulture == ["Two"] && partial.popCultureSources == nil)
        #expect(partial.details == nil)
        #expect(partial.tourGuideIntro == nil)
    }

    @Test func popCultureKnowsItsWebPages() throws {
        let json = #"{"place_id":"x","summary":"A tower.","tour_guide_intro":"Hi.","pop_culture":["One","Two"],"pop_culture_sources":[null,"https://www.news.example/tower"]}"#
        let whole = try JSONDecoder().decode(PlaceContent.self, from: Data(json.utf8))
        let kept = try JSONDecoder().decode(PlaceContent.self, from: JSONEncoder().encode(whole))   // as on the phone
        #expect(PartialPlaceContent(from: kept).popCultureSources == [nil, "https://www.news.example/tower"])
        #expect(URL(webAddress: "https://www.news.example/tower")?.siteName == "news.example")
        #expect(URL(webAddress: "tel:123") == nil && URL(webAddress: nil) == nil)
    }

    @Test func chaptersFollowTheNarration() {
        let chapters = PartialPlaceContent(from: FakeGuides.content()).chapters
        #expect(chapters.map(\.title) == ["Welcome", "A bit of history", "The ghost", "Pop culture", "Fun facts", "Tips for visiting"])
        #expect(chapters[3].body == "A movie.\n\nA meme.")
    }
}

@MainActor
struct BackendTests {
    @Test func everyFunctionIsFoundFromOneAddress() {
        #expect(Backend.url(for: "deleteUserData", base: "https://us-central1-demo.cloudfunctions.net/streamPlaceContent")?.absoluteString
                == "https://us-central1-demo.cloudfunctions.net/deleteUserData")
        #expect(Backend.url(for: "deleteUserData", base: "https://streamplacecontent-abc123-uc.a.run.app")?.absoluteString
                == "https://deleteuserdata-abc123-uc.a.run.app")
        #expect(Backend.url(for: "itineraryChat", base: "https://getplacecontent-abc123-uc.a.run.app")?.absoluteString
                == "https://itinerarychat-abc123-uc.a.run.app")
    }

    @Test func anAddressWeDoNotRecognizeIsRefused() {
        #expect(Backend.url(for: "deleteUserData", base: "https://example.com/other") == nil)
    }

    @Test func aReplyThatDoesNotBeginIsAskedForOnceMore() async throws {
        DeadLine.asked = 0
        URLProtocol.registerClass(DeadLine.self)
        defer { URLProtocol.unregisterClass(DeadLine.self) }
        // Generous, because GitHub's Macs can stand still for a while.
        let (bytes, _) = try await Backend.begin(URLRequest(url: DeadLine.url), within: .seconds(5))
        var lines: [String] = []
        for try await line in bytes.lines { lines.append(line) }
        #expect(lines == ["data: hello"] && DeadLine.asked == 2)
    }

    @Test func nobodyWaitsLongForSomethingThatDoesNotCome() async throws {
        let start = ContinuousClock.now
        await #expect(throws: URLError.self) {
            try await Backend.wait(for: .milliseconds(50)) { () async -> Bool in
                try? await Task.sleep(for: .seconds(60))
                return true
            }
        }
        #expect(ContinuousClock.now - start < .seconds(30))
        let answer = try await Backend.wait(for: .seconds(30)) { "here" }
        #expect(answer == "here")
    }

    @Test func nobodyWaitsLongForAnExtraEither() async throws {
        let (gate, open) = AsyncStream.makeStream(of: Void.self)
        var asked = 0, lates = 0
        let extra = Extra(within: .milliseconds(50)) { () -> String? in
            asked += 1
            for await _ in gate { break }
            return "proof \(asked)"
        } whenLate: { lates += 1 }
        #expect(await extra.value() == nil)   // goes on without it
        #expect(await extra.value() == nil && asked == 1)   // it's still on its way, so nobody asks again
        open.yield()
        #expect(await extra.value(isRequired: true) == "proof 1")   // the server insists, so this one waits

        #expect(await extra.value() == nil && asked == 2)   // used up, and the next one is late again
        open.yield()
        var late: String?
        for _ in 0..<1_000 where late == nil {
            try await Task.sleep(for: .milliseconds(5))
            late = await extra.value()
        }
        #expect(late == "proof 2" && asked == 2)   // came when nobody was waiting, and wasn't thrown away
        open.finish()
        #expect(await extra.value(isRequired: true) == "proof 3" && asked == 3)
        #expect(lates == 2)   // nobody went on without the third one
    }

    @Test func anExtraThatFailsIsAskedForAgain() async {
        var asked = 0
        let extra = Extra(within: .seconds(30)) { () -> String? in
            asked += 1
            return asked == 1 ? nil : "proof"
        }
        #expect(await extra.value() == nil)
        #expect(await extra.value() == "proof" && asked == 2)
    }

    @Test func theServersReasonIsRead() {
        #expect(Backend.errorCode(in: Data(#"{"error":"daily_cap_reached","message":"Try tomorrow"}"#.utf8)) == "daily_cap_reached")
        #expect(Backend.errorCode(in: Data("<html>".utf8)) == nil)
    }

    @Test func aTokenTheServerRefusedIsNotUsedAgain() {
        BackendAuth.needsNewToken = false
        defer { BackendAuth.needsNewToken = false }
        _ = Backend.errorCode(in: Data(#"{"error":"missing_token"}"#.utf8))
        #expect(!BackendAuth.needsNewToken)
        _ = Backend.errorCode(in: Data(#"{"error":"invalid_token"}"#.utf8))
        #expect(BackendAuth.needsNewToken)
    }

    @Test func aMissingRouteAndNoWayThereAreToldApart() {
        #expect(BackendFailure(status: 404, code: nil) == .notThere)
        #expect(BackendFailure(status: 404, code: "not_found") == .notThere)
        #expect(BackendFailure(status: 404, code: "no_route") == .refused(404, code: "no_route"))
        #expect(PlacesProblem(BackendFailure(status: 429, code: "daily_cap_reached")).message == ServerLimit.daily.message)
        #expect(PlacesProblem(BackendFailure(status: 429, code: "monthly_limit_reached")).isOutOfTokens)
        #expect(PlacesProblem(URLError(.timedOut)) == .unavailable)
        #expect(PlacesProblem(BackendFailure(status: 502, code: "places_unavailable")) == .unanswered)
    }

    /// As `/mapPins` and its neighbors send them (functions/src/places.ts).
    @Test func placesAreRead() throws {
        let json = """
            {"places": [{"id": "a", "name": "Ramiro", "lat": 38.72, "lng": -9.13, "types": ["restaurant"],
                         "typeLabel": "Seafood restaurant", "address": null, "rating": 4.4, "ratingCount": 24400}]}
            """
        let reply = try JSONDecoder().decode(PlacesService.Reply.self, from: Data(json.utf8)), place = try #require(reply.found.first)
        #expect(place.name == "Ramiro" && place.latitude == 38.72 && place.types == ["restaurant"])
        #expect(place.kind == "Seafood restaurant" && place.address == nil && place.ratingCount == 24_400)
        #expect(reply.known.places == [place] && !reply.known.isPart)
        #expect(try JSONDecoder().decode(PlacesService.Reply.self, from: Data(#"{"places": [], "isPart": true}"#.utf8)).known.isPart)
    }

    @Test func eachPauseIsLongerThanTheLast() {
        var pause = RetryPause()
        for seconds in [5, 10, 15] {
            pause.begin()
            #expect(!pause.isOver(RetryPause.step, at: .now + .seconds(60)), "the question is still on its way")
            let start = ContinuousClock.now
            pause.end()
            #expect(!pause.isOver(RetryPause.step, at: start + .seconds(seconds - 1)))
            #expect(pause.isOver(RetryPause.step, at: .now + .seconds(seconds)))
        }
    }
}

/// Stands in for the network at one address. The first request there never gets an answer.
private final class DeadLine: URLProtocol {
    static let url = URL(string: "https://dead-line.example/guide")!
    nonisolated(unsafe) static var asked = 0

    override class func canInit(with request: URLRequest) -> Bool { request.url == url }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.asked += 1
        guard Self.asked > 1, let response = HTTPURLResponse(url: Self.url, statusCode: 200, httpVersion: nil, headerFields: nil) else { return }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("data: hello\n".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

/// The codes come from functions/src: gate.ts, metering.ts, tokens.ts, budget.ts and auth.ts.
@MainActor
struct RefusalTests {
    @Test func eachLimitIsRecognized() {
        let refusals: [(status: Int, code: String, limit: ServerLimit)] = [
            (429, "rate_limited", .tooFast), (429, "daily_cap_reached", .daily), (429, "daily_chat_cap_reached", .daily),
            (429, "monthly_limit_reached", .monthly), (429, "network_limit", .network), (503, "budget_reached", .budget),
        ]
        for refusal in refusals {
            let error = ContentService.ContentError(status: refusal.status, code: refusal.code)
            #expect(error == .limited(refusal.limit))
            #expect(GuideFailure(error) == .limited(refusal.limit))
            #expect(PlannerFailure(status: refusal.status, code: refusal.code) == .limited(refusal.limit))
        }
    }

    @Test func otherRefusalsAreToldApart() {
        #expect(ServerLimit(status: 429, code: nil) == .tooFast)
        #expect(ContentService.ContentError(status: 402, code: "free_limit_reached") == .freeLimitReached)
        #expect(ContentService.ContentError(status: 401, code: "missing_token") == .unauthorized)
        #expect(ContentService.ContentError(status: 503, code: nil) == .badResponse)
        #expect(ContentService.ContentError(status: 404, code: nil) == .badResponse)
        #expect(GuideFailure(ContentService.ContentError(status: 404, code: "unknown_place")) == .placeIsGone)
        #expect(PlannerFailure(status: 402, code: "premium_required") == .needsPlus)
        #expect(PlannerFailure(status: 401, code: "invalid_token") == .notSignedIn)
        #expect(PlannerFailure(status: 500, code: "internal") == .unavailable)
        #expect(GuideFailure(URLError(.notConnectedToInternet)) == .offline)
        #expect(GuideFailure(URLError(.timedOut)) == .unavailable)
    }
}

/// Lines of the guide stream (functions/src/guide.ts).
@MainActor
struct GuideStreamTests {
    /// The event in a few words, or "skipped".
    private func read(_ json: String) throws -> String {
        switch try ContentService.event(from: Data(json.utf8)) {
        case .photos(let photos): "photos \(photos.map(\.url))"
        case .partial(let text): "partial \(text.summary ?? "")"
        case .opening(let opening): "opening \(opening.url) \(opening.seconds) s"
        case .complete(let guide): "complete \(guide.placeId) \(guide.summary)"
        case nil: "skipped"
        }
    }

    @Test func eachKindOfEventIsRead() throws {
        let photos = try read(#"{"type":"photos","photos":[{"url":"https://a.example/1.jpg","license":"CC0"}]}"#)
        #expect(photos == #"photos ["https://a.example/1.jpg"]"#)
        let partial = try read(#"{"type":"partial","content":{"summary":"A tow"}}"#)
        #expect(partial == "partial A tow")
        let opening = try read(#"{"type":"audio","audio_intro_url":"https://a.example/x-1.mp3","audio_intro_ms":9500}"#)
        #expect(opening == "opening https://a.example/x-1.mp3 9.5 s")
        let complete = try read(#"{"type":"complete","content":{"place_id":"x","name":"X","summary":"A tower.","tour_guide_intro":"Hi."}}"#)
        #expect(complete == "complete x A tower.")
    }

    @Test func anEventFromANewerServerIsSkipped() throws {
        let confetti = try read(#"{"type":"confetti"}"#), broken = try read("half a li")
        #expect(confetti == "skipped" && broken == "skipped")
    }

    @Test func anErrorEndsTheStream() {
        #expect(throws: ContentService.ContentError.badResponse) {
            _ = try read(#"{"type":"error","error":"internal"}"#)
        }
    }
}

struct PolylineTests {
    /// The example in Google's description of the format.
    @Test func googlesExampleDecodes() {
        let points = DirectionsService.decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@")
        #expect(points.map(\.latitude) == [38.5, 40.7, 43.252])
        #expect(points.map(\.longitude) == [-120.2, -120.95, -126.453])
    }

    @Test func aCutOffLineKeepsWhatItCan() {
        #expect(DirectionsService.decodePolyline("_p~iF~ps|U_ulL").count == 1)
        #expect(DirectionsService.decodePolyline("").isEmpty)
    }
}

struct LegalPageTests {
    @Test func wrappedLinesAreJoined() {
        let blocks = LegalPage.blocks(of: "# Title\n\nOne\ntwo.\n\n## Heading\n- first\n  more\n- second")
        #expect(blocks == [.paragraph("One two."), .heading("Heading"), .bullet("first more"), .bullet("second")])
    }

    @Test @MainActor func bothDocumentsShipWithTheApp() {
        for name in ["PRIVACY", "TERMS"] { #expect(Bundle.main.url(forResource: name, withExtension: "md") != nil) }
    }
}
