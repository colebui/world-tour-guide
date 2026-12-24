import Foundation
import Testing
@testable import WorldGuide

@MainActor
struct SavedStoreTests {
    let store = SavedStore(backend: MemoryLists())

    @Test func theHeartMakesFavoritesOnFirstUse() {
        #expect(store.toggleFavorite(makePlace("Tower")))
        #expect(store.isFavorite("tower"))
        #expect(store.lists.first?.isFavorites == true)
        #expect(!store.toggleFavorite(makePlace("Tower")))
        #expect(store.favorites.isEmpty)
    }

    @Test func aPlaceIsInAListOnce() {
        let list = store.createList(name: "Trip")
        store.add(makePlace("Tower"), to: list.id)
        store.add(makePlace("Tower"), to: list.id)
        #expect(store.list(list.id)?.items.count == 1)
    }

    @Test func namesAreTrimmedAndCut() {
        #expect(store.createList(name: "  Trip  ").name == "Trip")
        #expect(store.createList(name: "   ").name == "My list")
        #expect(store.createList(name: String(repeating: "a", count: 200)).name.count == SavedStore.nameLimit)
    }

    @Test func aListStopsAtItsLimit() {
        let list = store.createList(name: "Everything")
        for index in 0..<(SavedStore.itemLimit + 5) { store.add(makePlace("P\(index)"), to: list.id) }
        #expect(store.list(list.id)?.items.count == SavedStore.itemLimit)
    }

    @Test func reorderingListsKeepsFavoritesFirst() {
        store.toggleFavorite(makePlace("Tower"))
        for name in ["A", "B", "C"] { store.createList(name: name) }
        store.moveCustomLists(from: [2], to: 0)
        #expect(store.lists.map(\.name) == ["Favorites", "C", "A", "B"])
    }

    @Test func everySavedPlaceSaysWhichListItIsIn() {
        store.toggleFavorite(makePlace("Tower"))
        let list = store.createList(name: "Trip", places: [makePlace("Tower"), makePlace("Museum")])
        store.setDone(true, placeID: "museum", in: list.id)
        #expect(store.allPlaces.map(\.listName) == ["Favorites", "Trip", "Trip"])
        #expect(store.allPlaces.map(\.isDone) == [false, false, true])
        #expect(store.placeIDs == ["tower", "museum"])
    }

    /// Two phones can change one list at the same time, and at launch the places in a list may not
    /// have arrived yet. Writing the whole list back then would lose places.
    @Test func addingAndRemovingLeaveTheRestOfAListAlone() {
        let backend = LoggedLists(), store = SavedStore(backend: backend)
        store.toggleFavorite(makePlace("Tower"))
        store.toggleFavorite(makePlace("Tower"))
        let list = store.createList(name: "Trip")
        store.add(makePlace("Museum"), to: list.id)
        store.rename(list.id, to: "Weekend")
        store.remove("museum", from: list.id)
        store.remove("museum", from: list.id)
        store.deleteList(list.id)
        #expect(backend.log == ["add Tower to Favorites", "remove Tower from Favorites", "save Trip", "add Museum to Trip",
                                "rename to Weekend", "remove Museum from Weekend", "delete", "order 1"])
    }

    @Test func aFullFavoritesListSaysNo() {
        for index in 0..<SavedStore.itemLimit { #expect(store.toggleFavorite(makePlace("P\(index)"))) }
        #expect(!store.toggleFavorite(makePlace("One more")))
        #expect(!store.isFavorite("one more"))
    }

    @Test func aPlaceAddedOnTwoPhonesAtOnceShowsOnce() {
        let twice = PlaceList(name: "Trip", items: ["Tower", "Museum", "Tower"].map { SavedItem(place: makePlace($0)) })
        #expect(twice.withoutRepeats.items.map(\.name) == ["Tower", "Museum"])
    }
}

@MainActor
struct RecentsStoreTests {
    @Test func theNewestIsFirstAndNothingRepeats() {
        let recents = RecentsStore(file: nil)
        for name in ["A", "B", "A"] { recents.add(makePlace(name)) }
        #expect(recents.places.map(\.name) == ["A", "B"])
    }

    @Test func citiesAreLeftOut() {
        let recents = RecentsStore(file: nil)
        recents.add(makePlace("Lisbon", types: ["locality"]))
        #expect(recents.places.isEmpty)
    }

    @Test func theyComeBackAfterAQuitAndGoAwayWhenCleared() throws {
        let file = URL.temporaryDirectory.appending(path: "\(UUID().uuidString)/recents.json")
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        RecentsStore(file: file).add(makePlace("Tower"))
        #expect(RecentsStore(file: file).places.map(\.name) == ["Tower"])
        RecentsStore(file: file).clear()
        #expect(RecentsStore(file: file).places.isEmpty)
    }

    @Test func afterFourWeeksAPlaceIsForgotten() throws {
        let file = URL.temporaryDirectory.appending(path: "\(UUID().uuidString)/recents.json")
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        RecentsStore(file: file).add(makePlace("Tower"))
        #expect(RecentsStore(file: file, now: .now + 27 * 86_400).places.count == 1)
        #expect(RecentsStore(file: file, now: .now + 29 * 86_400).places.isEmpty)
        #expect(RecentsStore(file: file).places.isEmpty, "it's gone from the file too")
    }

    /// Google lets apps show its ratings but not keep them.
    @Test func ratingsStayOutOfTheFile() throws {
        let file = URL.temporaryDirectory.appending(path: "\(UUID().uuidString)/recents.json")
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let recents = RecentsStore(file: file)
        recents.add(makePlace("Tower", rating: 4.5, count: 900))
        #expect(recents.places.first?.rating == 4.5)
        let again = try #require(RecentsStore(file: file).places.first)
        #expect(again.rating == nil && again.ratingCount == nil && again.isLocated)
    }
}

@MainActor
struct AppSettingsTests {
    @Test func choicesAreKept() throws {
        let name = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let settings = AppSettings(defaults: defaults)
        #expect(!settings.autoPlay && settings.narrationSpeed == 1 && settings.interests == Interest.defaults)
        settings.autoPlay = true
        settings.narrationSpeed = 1.5
        settings.toggle(.sightseeing)
        settings.toggle(.shopping)
        let again = AppSettings(defaults: defaults)
        #expect(again.autoPlay && again.narrationSpeed == 1.5)
        #expect(again.interests == [.food, .drinks, .outdoors, .shopping], "kept in one order, whatever was tapped first")
    }
}
