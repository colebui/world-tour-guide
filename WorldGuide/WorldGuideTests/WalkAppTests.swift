import CoreLocation
import Foundation
import Testing
@testable import WorldGuide

/// Where Walk mode meets the rest of the app: saved places going in, tapped alerts coming out.
@MainActor
struct WalkAppTests {
    private final class Nowhere: WalkSource {
        func popular(around point: GeoPoint, interests: [String]) async throws -> [WalkCandidate] { [] }
        func trending(around point: GeoPoint) async throws -> WalkTrends { WalkTrends() }
        func teasers(for placeIDs: [String]) async throws -> [WalkTeaser] { [] }
    }

    private let walk = WalkMode(file: WalkStateFile(url: nil), source: Nowhere())

    private func alert(_ name: String, event: String? = nil) -> WalkRecord {
        WalkRecord(id: UUID(), date: .now, kind: event == nil ? .popular : .event, placeID: name.lowercased(), name: name,
                   point: GeoPoint(lat: 38.71, lng: -9.14), types: ["museum"], note: "Museum.", event: event)
    }

    private func saved(_ name: String, isDone: Bool = false) -> WalkSavedPlace {
        WalkSavedPlace(placeID: name.lowercased(), name: name, point: GeoPoint(lat: 38.71, lng: -9.14), types: [], isDone: isDone)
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

    /// On a new phone all lists arrive from the server at once. Nobody just saved what's on them.
    @Test func placesFromTheServerAreNotJustSaved() {
        var trip = PlaceList(name: "Trip", items: [makePlace("Tower"), makePlace("Park")].map(SavedItem.init))
        trip.lastModified = .now.addingTimeInterval(-3_600)
        let store = SavedStore(backend: MemoryLists([trip]))
        #expect(WalkSavedPlace.changedNow(in: store.lists).isEmpty)
        store.toggleFavorite(makePlace("Cafe"))
        #expect(WalkSavedPlace.changedNow(in: store.lists) == ["cafe"])
        store.setDone(true, placeID: "park", in: trip.id)
        #expect(WalkSavedPlace.changedNow(in: store.lists) == ["cafe", "tower", "park"])
    }

    /// With a wrong position, the café they're in would look like one they saved somewhere else.
    @Test func onlyAnExactPositionSaysWhereAPlaceWasSaved() {
        let manager = LocationManager(), here = UserLocation(manager: manager)
        func move(to latitude: Double, accuracy: CLLocationAccuracy) {
            manager.location = CLLocation(coordinate: .init(latitude: latitude, longitude: -9.14), altitude: 0, horizontalAccuracy: accuracy,
                                          verticalAccuracy: -1, timestamp: .now)
        }
        move(to: 38.71, accuracy: 65)
        move(to: 38.72, accuracy: 1_414)   // from a cell tower
        move(to: 38.73, accuracy: -1)   // Core Location's way to say it's not valid
        #expect(here.coordinate?.latitude == 38.73)
        #expect(here.lastExact?.coordinate.latitude == 38.71)
    }

    /// If iOS closes the app before the walk begins, it still has to know what they just saved close by. What they saved
    /// far away from the place is news there, so that isn't kept.
    @Test func whatWasSavedCloseByIsKept() {
        let url = URL.temporaryDirectory.appending(path: "walk-\(UUID()).json")
        defer { try? FileManager.default.removeItem(at: url) }
        let walk = WalkMode(file: WalkStateFile(url: url), source: Nowhere())
        func here(_ latitude: Double) -> WalkEngine.Fix { .init(point: GeoPoint(lat: latitude, lng: -9.14), accuracy: 10, speed: nil, date: .now) }
        walk.savedPlacesChanged([saved("Tower")], justNow: ["tower"], here: here(38.711))   // 110 m from it
        walk.savedPlacesChanged([saved("Tower"), saved("Cafe")], justNow: ["cafe"], here: here(38.75))
        #expect(Array(WalkStateFile(url: url).load().memory.justSaved.keys) == ["tower"])
        let next = WalkMode(file: WalkStateFile(url: url), source: Nowhere())
        #expect(next.session.mayHaveSavedNearby(saved("Tower"), within: 200))
    }

    /// Only for three hours, though, also when the app stays open. After that it says nothing but where someone was.
    @Test func whatWasSavedCloseByIsForgottenAgain() async throws {
        let url = URL.temporaryDirectory.appending(path: "walk-\(UUID()).json")
        defer { try? FileManager.default.removeItem(at: url) }
        var state = WalkState()
        state.memory.justSaved = ["tower": .now.addingTimeInterval(0.5 - WalkMemory.justSavedFor), "cafe": .now.addingTimeInterval(-3_600)]
        let walk = WalkMode(file: WalkStateFile(url: url), source: Nowhere(), state: state)
        try await Task.sleep(for: .seconds(0.6))
        walk.settings.distance = .far
        #expect(Array(WalkStateFile(url: url).load().memory.justSaved.keys) == ["cafe"])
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
        #expect(walk.isMuted(alert("Tower")) && walk.isMuted(alert("Tower", event: "Concert")) && !walk.isMuted(alert("Cafe")))
        walk.unmute(muted)
        #expect(walk.mutedPlaces.isEmpty)
        walk.mute(alert("Tower"))
        walk.unmute(alert("Tower", event: "Concert"))
        #expect(!walk.isMuted(alert("Tower", event: "Concert")), "the place kept it silent")
    }

    @Test func savingAMutedPlaceBringsItBack() {
        walk.mute(alert("Tower"))
        walk.mute(alert("Cafe"))
        walk.savedPlacesChanged([saved("Tower")], justNow: ["tower"], here: nil)
        #expect(walk.mutedPlaces.map(\.name) == ["Cafe"])
        #expect(walk.savedCount == 1)
        walk.mute(alert("Tower"))
        #expect(walk.savedCount == 0, "a muted place doesn't come up")
        walk.savedPlacesChanged([saved("Tower", isDone: true)], justNow: [], here: nil)
        #expect(walk.mutedPlaces.count == 2, "ticking it off isn't saving it")
    }

    @Test func mutingAnEventLeavesItsPlaceAlone() {
        walk.handleTap(WalkTap(record: alert("Blue Bar", event: "Karaoke"), isExample: false), action: WalkNotifier.Action.mute.rawValue)
        #expect(walk.mutedPlaces.map(\.name) == ["Karaoke at Blue Bar"])
        #expect(!walk.mutedPlaces.contains { $0.id == "blue bar" })
    }

    /// The number on Walk mode's screen says how many of today's alerts have come, which clearing the list doesn't change.
    @Test func clearingTheListKeepsTheCount() {
        var state = WalkState()
        state.memory.remember(alert("Tower"), key: "tower")
        let walk = WalkMode(file: WalkStateFile(url: nil), source: Nowhere(), state: state)
        #expect(walk.recentAlerts.map(\.name) == ["Tower"])
        walk.clearRecentAlerts()
        #expect(walk.recentAlerts.isEmpty)
        #expect(walk.alertsToday == 1)
    }

    @Test func leavingClearsThePersonButNotTheirChoices() {
        walk.settings.distance = .far
        walk.savedPlacesChanged([saved("Tower")], justNow: ["tower"], here: nil)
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
