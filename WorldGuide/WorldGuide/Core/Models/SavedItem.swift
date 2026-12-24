import CoreLocation
import Foundation

/// One place inside a list. Field names are the stored Firestore format; don't rename them.
nonisolated struct SavedItem: Codable, Identifiable, Hashable, Sendable {
    let id: String          // Google place ID
    let name: String
    let lat: Double
    let lng: Double
    let types: [String]
    var isDone: Bool

    init(place: Place) {
        id = place.id
        name = place.name
        lat = place.latitude
        lng = place.longitude
        types = place.types
        isDone = false
    }

    var place: Place {
        Place(id: id, name: name, coordinate: CLLocationCoordinate2D(latitude: lat, longitude: lng), types: types)
    }
}

/// A saved place with the list it's in, for anything that needs every saved place at once.
nonisolated struct SavedPlace: Hashable, Sendable {
    let place: Place
    let listID: UUID
    let listName: String
    let isFavorite: Bool
    let isDone: Bool
}
