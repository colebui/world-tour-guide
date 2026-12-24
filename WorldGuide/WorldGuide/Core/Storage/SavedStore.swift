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
    func save(_ list: PlaceList, order: Int)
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
        return list
    }

    func rename(_ id: UUID, to name: String) {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        update(id) { $0.name = String(name.prefix(Self.nameLimit)) }
    }

    func deleteList(_ id: UUID) {
        lists.removeAll { $0.id == id }
        backend.delete(id)
        backend.saveOrder(lists.map(\.id))
    }

    /// Offsets are positions in `customLists`, which is what the screen shows.
    func moveCustomLists(from source: IndexSet, to destination: Int) {
        var custom = customLists
        custom.move(fromOffsets: source, toOffset: destination)
        lists = lists.filter(\.isFavorites) + custom
        backend.saveOrder(lists.map(\.id))
    }

    // MARK: - Places in lists

    /// Turns a place's Favorites heart on or off. Returns whether it's a favorite now.
    @discardableResult
    func toggleFavorite(_ place: Place) -> Bool {
        let isFavorite = isFavorite(place.id)
        if isFavorite {
            remove(place.id, from: PlaceList.favoritesID)
        } else {
            if list(PlaceList.favoritesID) == nil {
                lists.insert(PlaceList(id: PlaceList.favoritesID, name: "Favorites"), at: 0)
            }
            add(place, to: PlaceList.favoritesID)
        }
        return !isFavorite
    }

    func add(_ place: Place, to id: UUID) {
        update(id) { list in
            guard !list.contains(place.id), list.items.count < Self.itemLimit else { return }
            list.items.append(SavedItem(place: place))
        }
    }

    func remove(_ placeID: String, from id: UUID) {
        update(id) { $0.items.removeAll { $0.id == placeID } }
    }

    func setDone(_ isDone: Bool, placeID: String, in id: UUID) {
        update(id) { list in
            guard let index = list.items.firstIndex(where: { $0.id == placeID }) else { return }
            list.items[index].isDone = isDone
        }
    }

    func moveItems(in id: UUID, from source: IndexSet, to destination: Int) {
        update(id) { $0.items.move(fromOffsets: source, toOffset: destination) }
    }

    /// The same limits are enforced by the Firestore rules.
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

    func observe(_ onChange: @escaping ([PlaceList]) -> Void) {
        self.onChange = onChange
        // Linking a guest account to Apple keeps the same user, so lists stay. Signing in to
        // another account switches to that account's lists.
        authHandle = Auth.auth().addStateDidChangeListener { [weak self] _, user in
            self?.follow(user?.uid)
        }
    }

    private func follow(_ newUID: String?) {
        guard newUID != uid else { return }
        listener?.remove()
        listener = nil
        uid = newUID
        onChange?([])
        guard let lists = collection else { return }
        listener = lists.order(by: "order").addSnapshotListener { [weak self] snapshot, error in
            if let error {
                Logger.app.error("lists listener: \(error.localizedDescription, privacy: .public)")
                return
            }
            self?.onChange?(snapshot?.documents.compactMap { try? $0.data(as: PlaceList.self) } ?? [])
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
    func saveOrder(_ ids: [UUID]) {}
    func delete(_ id: UUID) {}
}
