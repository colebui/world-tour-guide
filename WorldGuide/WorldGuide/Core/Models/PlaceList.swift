import Foundation

/// A named list of saved places, stored at `users/{uid}/lists/{id}`. The array order of
/// `SavedStore.lists` is the order the person arranged them in.
nonisolated struct PlaceList: Codable, Identifiable, Hashable, Sendable {
    let id: UUID
    var name: String
    var lastModified: Date
    var items: [SavedItem]

    init(id: UUID = UUID(), name: String, items: [SavedItem] = []) {
        self.id = id
        self.name = name
        lastModified = Date()
        self.items = items
    }

    /// Favorites is an ordinary list with a fixed ID, so it syncs and is protected like any other.
    static let favoritesID = UUID(uuidString: "FA0817E5-0000-4000-8000-000000000001")!

    var isFavorites: Bool { id == Self.favoritesID }
    func contains(_ placeID: String) -> Bool { items.contains { $0.id == placeID } }

    /// Two phones that add the same place at once can leave it in the list twice.
    var withoutRepeats: PlaceList {
        var seen = Set<String>(), list = self
        list.items = items.filter { seen.insert($0.id).inserted }
        return list
    }
}
