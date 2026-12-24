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

@MainActor
struct GuideContentTests {
    @Test func aHalfWrittenGuideStillDecodes() throws {
        let json = #"{"summary":"A tower.","stories":[{"title":"The duel"}],"fun_facts":["One"],"details":"oops"}"#
        let partial = try JSONDecoder().decode(PartialPlaceContent.self, from: Data(json.utf8))
        #expect(partial.summary == "A tower.")
        #expect(partial.stories == [.init(first: "The duel", second: nil)])
        #expect(partial.details == nil)
        #expect(partial.tourGuideIntro == nil)
    }

    @Test func chaptersFollowTheNarration() {
        let chapters = PartialPlaceContent(from: FakeGuides.content()).chapters
        #expect(chapters.map(\.title) == ["Welcome", "A bit of history", "The ghost", "Fun facts", "Tips for visiting"])
        #expect(chapters[3].body == "One.\n\nTwo.")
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
