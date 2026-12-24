import Foundation
import Testing
@testable import WorldGuide

/// Where Walk mode meets the rest of the app: saved places going in, tapped alerts coming out.
@MainActor
struct WalkAppTests {
    private final class Nowhere: WalkSource {
        func popular(around point: GeoPoint, interests: [String]) async throws -> [WalkCandidate] { [] }
        func trending(around point: GeoPoint) async throws -> (hot: [WalkCandidate], events: [WalkCandidate]) { ([], []) }
        func teasers(for placeIDs: [String]) async throws -> [WalkTeaser] { [] }
    }

    private let walk = WalkMode(file: WalkStateFile(url: nil), source: Nowhere())

    private func alert(_ name: String) -> WalkRecord {
        WalkRecord(id: UUID(), date: .now, kind: .popular, candidateID: name.lowercased(), placeID: name.lowercased(), name: name,
                   point: GeoPoint(lat: 38.71, lng: -9.14), types: ["museum"], note: "Museum.")
    }

    @Test func savedPlacesAreListedOncePerPlace() {
        let tower = makePlace("Tower"), cafe = makePlace("Cafe"), park = makePlace("Park")
        let trip = PlaceList(name: "Trip", items: [tower, cafe, park, makePlace("Nowhere", latitude: 0, longitude: 0)].map(SavedItem.init))
        let store = SavedStore(backend: MemoryLists([trip]))
        store.toggleFavorite(tower)
        store.setDone(true, placeID: "park", in: trip.id)
        let second = store.createList(name: "Again", places: [park])
        let saved = Dictionary(uniqueKeysWithValues: WalkSavedPlace.all(in: store.allPlaces).map { ($0.placeID, $0) })
        #expect(saved.count == 3, "a place without a location can't be walked past")
        #expect(saved["tower"]?.listName == nil, "a favorite is called that, whatever else it's on")
        #expect(saved["cafe"]?.listName == "Trip")
        #expect(saved["park"]?.listName == second.name, "ticked off on one list, but still to do on another")
        #expect(saved["park"]?.isDone == false)
    }

    @Test func tappingAnAlertAsksForItsGuide() {
        walk.handleTap(WalkTap(record: alert("Tower"), isExample: false), action: "com.apple.UNNotificationDefaultActionIdentifier")
        #expect(walk.openRequest?.placeID == "tower")
        #expect(walk.openRequest?.wantsDirections == false)
        walk.handleTap(WalkTap(record: alert("Cafe"), isExample: false), action: WalkNotifier.Action.directions.rawValue)
        #expect(walk.openRequest?.placeID == "cafe")
        #expect(walk.openRequest?.wantsDirections == true)
    }

    @Test func swipingAnAlertAwayOpensNothing() {
        walk.handleTap(WalkTap(record: alert("Tower"), isExample: false), action: "com.apple.UNNotificationDismissActionIdentifier")
        #expect(walk.openRequest == nil)
    }

    @Test func mutingFromAnAlertCanBeUndone() throws {
        walk.handleTap(WalkTap(record: alert("Tower"), isExample: false), action: WalkNotifier.Action.mute.rawValue)
        #expect(walk.openRequest == nil)
        let muted = try #require(walk.mutedPlaces.first)
        #expect(muted.name == "Tower")
        walk.unmute(muted)
        #expect(walk.mutedPlaces.isEmpty)
    }

    @Test func leavingClearsThePersonButNotTheirChoices() {
        walk.settings.distance = .far
        walk.savedPlacesChanged([WalkSavedPlace(placeID: "tower", name: "Tower", point: GeoPoint(lat: 1, lng: 1), types: [], isDone: false)])
        walk.mute(alert("Cafe"))
        #expect(walk.savedCount == 1)
        walk.forgetPerson()
        #expect(walk.savedCount == 0 && walk.mutedPlaces.isEmpty)
        #expect(walk.settings.distance == .far)
    }

    /// Guards the Info.plist entries Walk mode can't work without. iOS closes the app if it asks for
    /// background location without the first one.
    @Test func infoPlistAllowsBackgroundLocation() {
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String]
        #expect(modes?.contains("location") == true)
        #expect(modes?.contains("audio") == true, "narration needs this one")
        #expect(Bundle.main.object(forInfoDictionaryKey: "NSLocationWhenInUseUsageDescription") != nil)
        #expect(Bundle.main.object(forInfoDictionaryKey: "NSLocationAlwaysAndWhenInUseUsageDescription") == nil, "we never ask for that")
    }
}
