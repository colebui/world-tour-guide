import Foundation
import Observation
import OSLog
import SwiftUI
import FirebaseAuth
import FirebaseFirestore

/// Where lists are kept. The app uses Firestore; demo mode and tests use memory.
protocol ListsBackend: AnyObject {
    /// Calls back with the signed-in person's lists now, and again whenever they change.
    func observe(_ onChange: @escaping ([PlaceList]) -> Void)
    /// Replaces a whole list.
    func save(_ list: PlaceList, order: Int)
    /// Adds one place to a list, or starts the list with it. This never removes anything, so it's
    /// safe at launch, when the places already in the list may not have arrived yet.
    func add(_ item: SavedItem, to list: PlaceList, order: Int)
    /// Takes one place out and leaves the rest alone, for the same reason.
    func remove(_ item: SavedItem, from list: PlaceList)
    func rename(_ list: PlaceList)
    func saveOrder(_ ids: [UUID])
    func delete(_ id: UUID)
}

/// Everything someone saved: Favorites plus their own lists. Changes show at once and sync behind
/// the scenes, including after being offline.
@Observable
final class SavedStore {
    /// All lists, Favorites included, in the person's order.
    private(set) var lists: [PlaceList] = []

    @ObservationIgnored private let backend: any ListsBackend

    init(backend: any ListsBackend) {
        self.backend = backend
        backend.observe { [weak self] lists in self?.lists = lists }
    }

    // MARK: - Reading

    var favorites: [SavedItem] { lists.first(where: \.isFavorites)?.items ?? [] }
    /// The lists the person made, without Favorites.
    var customLists: [PlaceList] { lists.filter { !$0.isFavorites } }
    var placeIDs: Set<String> { Set(lists.flatMap { $0.items.map(\.id) }) }

    /// Every saved place with the list it's in. A place in two lists appears twice.
    var allPlaces: [SavedPlace] {
        lists.flatMap { list in
            list.items.map {
                SavedPlace(place: $0.place, listID: list.id, listName: list.name,
                           isFavorite: list.isFavorites, isDone: $0.isDone)
            }
        }
    }

    func list(_ id: UUID) -> PlaceList? { lists.first { $0.id == id } }
    func isFavorite(_ placeID: String) -> Bool { lists.first(where: \.isFavorites)?.contains(placeID) ?? false }
    func isSaved(_ placeID: String) -> Bool { lists.contains { $0.contains(placeID) } }

    // MARK: - Lists

    @discardableResult
    func createList(name: String, places: [Place] = []) -> PlaceList {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let list = PlaceList(name: String((name.isEmpty ? "My list" : name).prefix(Self.nameLimit)),
                             items: places.map(SavedItem.init))
        lists.append(list)
        backend.save(list, order: lists.count - 1)
        Journey.log(.listCreated)
        if !places.isEmpty { Journey.log(.listPlaceAdded) }
        return list
    }

    func rename(_ id: UUID, to name: String) {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, let index = lists.firstIndex(where: { $0.id == id }) else { return }
        Journey.log(.listRenamed)
        lists[index].name = String(name.prefix(Self.nameLimit))
        lists[index].lastModified = Date()
        backend.rename(lists[index])
    }

    func deleteList(_ id: UUID) {
        Journey.log(.listDeleted)
        lists.removeAll { $0.id == id }
        backend.delete(id)
        backend.saveOrder(lists.map(\.id))
    }

    /// Offsets are positions in `customLists`, which is what the screen shows.
    func moveCustomLists(from source: IndexSet, to destination: Int) {
        var custom = customLists
        custom.move(fromOffsets: source, toOffset: destination)
        lists = lists.filter(\.isFavorites) + custom
        Journey.log(.listMoved)
        backend.saveOrder(lists.map(\.id))
    }

    // MARK: - Places in lists

    /// Turns a place's Favorites heart on or off. Returns whether it's a favorite now, which it isn't
    /// when Favorites is full.
    @discardableResult
    func toggleFavorite(_ place: Place) -> Bool {
        if isFavorite(place.id) {
            remove(place.id, from: PlaceList.favoritesID)
        } else {
            if list(PlaceList.favoritesID) == nil {
                lists.insert(PlaceList(id: PlaceList.favoritesID, name: "Favorites"), at: 0)
            }
            add(place, to: PlaceList.favoritesID)
            if !isFavorite(place.id) { Journey.log(.favoriteFull) }
        }
        return isFavorite(place.id)
    }

    func add(_ place: Place, to id: UUID) {
        guard let index = lists.firstIndex(where: { $0.id == id }), !lists[index].contains(place.id),
              lists[index].items.count < Self.itemLimit else { return }
        let item = SavedItem(place: place)
        lists[index].items.append(item)
        Journey.log(lists[index].isFavorites ? .favoriteAdded : .listPlaceAdded)
        lists[index].lastModified = Date()
        backend.add(item, to: lists[index], order: index)
    }

    func remove(_ placeID: String, from id: UUID) {
        guard let index = lists.firstIndex(where: { $0.id == id }),
              let item = lists[index].items.first(where: { $0.id == placeID }) else { return }
        lists[index].items.removeAll { $0.id == placeID }
        Journey.log(lists[index].isFavorites ? .favoriteRemoved : .listPlaceRemoved)
        lists[index].lastModified = Date()
        backend.remove(item, from: lists[index])
    }

    func setDone(_ isDone: Bool, placeID: String, in id: UUID) {
        Journey.log(isDone ? .listVisited : .listUnvisited)
        update(id) { list in
            guard let index = list.items.firstIndex(where: { $0.id == placeID }) else { return }
            list.items[index].isDone = isDone
        }
    }

    func moveItems(in id: UUID, from source: IndexSet, to destination: Int) {
        Journey.log(.listPlacesMoved)
        update(id) { $0.items.move(fromOffsets: source, toOffset: destination) }
    }

    /// The Firestore rules stop a little further on, so that two full Favorites fit into one.
    static let nameLimit = 80
    static let itemLimit = 300

    private func update(_ id: UUID, _ change: (inout PlaceList) -> Void) {
        guard let index = lists.firstIndex(where: { $0.id == id }) else { return }
        change(&lists[index])
        lists[index].lastModified = Date()
        backend.save(lists[index], order: index)
    }
}

// MARK: - Firestore

/// Lists at `users/{uid}/lists/{listID}`. Firestore keeps a copy on the phone, so reading and saving
/// work offline and catch up later.
final class FirestoreLists: ListsBackend {
    private let db = Firestore.firestore()
    private var onChange: (([PlaceList]) -> Void)?
    private var listener: ListenerRegistration?
    private var authHandle: AuthStateDidChangeListenerHandle?
    private var uid: String?
    private var isGuest = false
    private var latest: [PlaceList] = []

    func observe(_ onChange: @escaping ([PlaceList]) -> Void) {
        self.onChange = onChange
        authHandle = Auth.auth().addStateDidChangeListener { [weak self] _, user in self?.follow(user) }
    }

    /// Switches to another person's lists. Linking a guest account to Apple keeps the same ID, so
    /// nothing changes then. When a guest signs in to an account that already exists, what they saved
    /// as a guest goes with them.
    private func follow(_ user: User?) {
        let guestLists = isGuest && user?.isAnonymous == false ? latest : []
        isGuest = user?.isAnonymous ?? false
        guard user?.uid != uid else { return }
        listener?.remove()
        listener = nil
        uid = user?.uid
        publish([])
        guard let collection else { return }
        carryOver(guestLists)
        listener = collection.order(by: "order").addSnapshotListener { [weak self] snapshot, error in
            if let error {
                Logger.app.error("lists listener: \(error.localizedDescription, privacy: .public)")
                return
            }
            self?.publish(snapshot?.documents.compactMap { try? $0.data(as: PlaceList.self) } ?? [])
        }
    }

    private func publish(_ lists: [PlaceList]) {
        latest = lists.map(\.withoutRepeats)
        onChange?(latest)
    }

    private func carryOver(_ lists: [PlaceList]) {
        for (index, list) in lists.enumerated() {
            if list.isFavorites {
                for item in list.items { add(item, to: list, order: 0) }
            } else {
                save(list, order: 1_000 + index)   // after the lists the account already has
            }
        }
    }

    private var collection: CollectionReference? {
        uid.map { db.collection("users").document($0).collection("lists") }
    }

    func save(_ list: PlaceList, order: Int) {
        do {
            var data = try Firestore.Encoder().encode(list)
            data["order"] = order
            collection?.document(list.id.uuidString).setData(data)
        } catch {
            Logger.app.error("couldn't save list: \(error.localizedDescription, privacy: .public)")
        }
    }

    func add(_ item: SavedItem, to list: PlaceList, order: Int) {
        do {
            var data = try Firestore.Encoder().encode(list)
            data["order"] = order
            data["items"] = FieldValue.arrayUnion([try Firestore.Encoder().encode(item)])
            collection?.document(list.id.uuidString).setData(data, merge: true)
        } catch {
            Logger.app.error("couldn't add a place: \(error.localizedDescription, privacy: .public)")
        }
    }

    func remove(_ item: SavedItem, from list: PlaceList) {
        // Firestore finds the place by comparing every field, so this names it both ticked and not.
        let versions = [true, false].compactMap { isDone -> [String: Any]? in
            var version = item
            version.isDone = isDone
            return try? Firestore.Encoder().encode(version)
        }
        collection?.document(list.id.uuidString).updateData([
            "items": FieldValue.arrayRemove(versions), "lastModified": Timestamp(date: list.lastModified),
        ])
    }

    func rename(_ list: PlaceList) {
        collection?.document(list.id.uuidString)
            .updateData(["name": list.name, "lastModified": Timestamp(date: list.lastModified)])
    }

    func saveOrder(_ ids: [UUID]) {
        guard let collection else { return }
        let batch = db.batch()
        for (order, id) in ids.enumerated() {
            batch.updateData(["order": order], forDocument: collection.document(id.uuidString))
        }
        batch.commit()
    }

    func delete(_ id: UUID) {
        collection?.document(id.uuidString).delete()
    }
}

/// Lists that vanish when the app closes.
final class MemoryLists: ListsBackend {
    private let initial: [PlaceList]
    init(_ lists: [PlaceList] = []) { initial = lists }
    func observe(_ onChange: @escaping ([PlaceList]) -> Void) { onChange(initial) }
    func save(_ list: PlaceList, order: Int) {}
    func add(_ item: SavedItem, to list: PlaceList, order: Int) {}
    func remove(_ item: SavedItem, from list: PlaceList) {}
    func rename(_ list: PlaceList) {}
    func saveOrder(_ ids: [UUID]) {}
    func delete(_ id: UUID) {}
}
