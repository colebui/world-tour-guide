import CoreLocation
import Testing
@testable import WorldGuide

@MainActor
struct RouterTests {
    let router = Router()

    @Test func openingAPlacePushesItInTheCurrentTab() {
        router.tab = .discover
        router.open(makePlace("Tile Museum"), source: "row/1")
        #expect(router.discoverPath == [.place(makePlace("Tile Museum"), source: "row/1")])
        #expect(router.mapPath.isEmpty)
    }

    @Test func openingThePlaceOnTopAgainDoesNothing() {
        router.open(makePlace("Tile Museum"), source: "a")
        router.open(makePlace("Tile Museum"), source: "b")
        #expect(router.mapPath.count == 1)
    }

    @Test func openingClosesASheet() {
        router.sheet = .player
        router.open(makePlace("Tile Museum"))
        #expect(router.sheet == nil)
    }

    @Test func aNotificationCanOpenAPlaceBeforeAnyViewExists() {
        router.tab = .saved
        router.open(placeID: "abc", name: "Belém Tower", action: .directions(.walk))
        #expect(router.tab == .map)
        guard case .place(let place, _)? = router.mapPath.last else { Issue.record("nothing was pushed"); return }
        #expect(place.id == "abc")
        #expect(!place.isLocated)
        #expect(router.takeAction(for: "someone else") == nil)
        #expect(router.takeAction(for: "abc") == .directions(.walk))
        #expect(router.takeAction(for: "abc") == nil, "an action runs once")
    }

    @Test func anActionThatNeverRanIsNotLeftForLater() {
        router.open(makePlace("Tile Museum"), action: .directions(.walk))
        router.open(makePlace("Cafe"))
        #expect(router.takeAction(for: "tile museum") == nil)
    }

    /// A page closes what covers the tabs by watching this, so it has to change for the same place too.
    @Test func everyOpeningCounts() {
        router.open(makePlace("Tile Museum"))
        router.open(makePlace("Tile Museum"))
        #expect(router.openings == 2)
    }

    @Test func showMapGoesBackToTheBareMap() {
        router.open(makePlace("Tile Museum"))
        router.sheet = .settings
        router.showMap()
        #expect(router.tab == .map && router.mapPath.isEmpty && router.sheet == nil)
    }

    @Test func thePlannerIsOnlyOnScreenInItsOwnTab() {
        router.tab = .discover
        router.push(.planner(prompt: nil))
        #expect(router.isPlanning)
        router.tab = .map
        #expect(!router.isPlanning)
        router.closePages()
        #expect(router.discoverPath.isEmpty)
    }
}
