import CoreLocation
import MapKit
import Observation
import OSLog
import SwiftUI

/// The map's pins, the selected place and the route on screen.
@Observable
final class MapModel {
    private(set) var places: [Place] = []
    private(set) var isLoading = false
    private(set) var failedToLoad = false
    /// Which kind of place to show. Nil means sights.
    private(set) var filter: Interest?
    var selectedID: String?
    var showsSatellite = false
    private(set) var route: ActiveRoute?
    /// A list being shown on its own, for example "Lisbon plan".
    private(set) var shownList: ShownList?
    /// Set to move the map. The map screen clears it once it has moved.
    var cameraRequest: CameraRequest?

    struct ActiveRoute {
        let place: Place
        var option: TravelOption
        var options: [TravelOption]
    }

    struct ShownList {
        let name: String
        let places: [Place]
    }

    struct CameraRequest: Equatable {
        let id = UUID()
        let region: MKCoordinateRegion
        static func == (a: CameraRequest, b: CameraRequest) -> Bool { a.id == b.id }
    }

    var selectedPlace: Place? { selectedID.flatMap { id in places.first { $0.id == id } } }

    @ObservationIgnored private let source: any PlacesSource
    @ObservationIgnored private var region: MKCoordinateRegion?
    @ObservationIgnored private var searchTask: Task<Void, Never>?
    /// Areas already searched and what was found there, so panning back costs nothing.
    @ObservationIgnored private var areas: [Area] = []

    private struct Area {
        let center: CLLocationCoordinate2D
        let radius: Double
        let filter: Interest?
        let places: [Place]
    }

    init(source: any PlacesSource) { self.source = source }

    var visibleRegion: MKCoordinateRegion? { region }

    // MARK: - Pins

    /// The map came to rest somewhere: show what's there.
    func cameraSettled(on region: MKCoordinateRegion) {
        self.region = region
        search(region, after: .milliseconds(350))
    }

    func setFilter(_ interest: Interest?) {
        filter = interest
        selectedID = nil
        shownList = nil
        if let region { search(region, after: .zero) }
    }

    func reload() {
        if let region { search(region, after: .zero) }
    }

    private func search(_ region: MKCoordinateRegion, after delay: Duration) {
        searchTask?.cancel()
        // Zoomed out past a city there's nothing useful to pin. A list stays on its own.
        guard region.span.latitudeDelta < 1.5, shownList == nil else { return }
        let radius = min(max(region.span.latitudeDelta * 111_000 / 2, 300), 5_000)
        let filter = filter
        if let area = areas.last(where: { $0.filter == filter && $0.covers(region.center, radius: radius) }) {
            return pin(area.places)
        }
        searchTask = Task {
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            isLoading = true
            defer { isLoading = false }
            do {
                let found = try await source.nearby(types: filter?.placeTypes ?? PlacesService.sightTypes,
                                                    around: region.center, radius: radius)
                guard !Task.isCancelled else { return }
                areas.append(Area(center: region.center, radius: radius, filter: filter, places: found))
                if areas.count > 40 { areas.removeFirst() }
                failedToLoad = false
                if places.isEmpty { Perf.mark(.firstPins) }
                pin(found)
            } catch {
                guard !Task.isCancelled else { return }
                Logger.network.error("pins: \(error.localizedDescription, privacy: .public)")
                failedToLoad = true
            }
        }
    }

    private func pin(_ found: [Place]) {
        var found = found
        // Keep the selected pin and the destination, even if they aren't in this area's results.
        for place in [selectedPlace, route?.place].compactMap({ $0 }) where !found.contains(place) { found.append(place) }
        if found != places { places = found }
    }

    // MARK: - Moving

    /// Puts a place on the map, selected.
    func focus(on place: Place) {
        guard place.isLocated else { return }
        if place.isArea {
            selectedID = nil
            shownList = nil
            move(to: place.coordinate, meters: 5_000)
        } else {
            if !places.contains(place) { places.append(place) }
            selectedID = place.id
            move(to: place.coordinate, meters: 900)
        }
    }

    /// Shows just these places, all in view, until `closeList()`.
    func show(_ list: [Place], named name: String) {
        let list = list.filter(\.isLocated)
        guard !list.isEmpty else { return }
        searchTask?.cancel()
        selectedID = nil
        route = nil
        shownList = ShownList(name: name, places: list)
        places = list
        fit(list.reduce(MKMapRect.null) { $0.union(MKMapRect(origin: MKMapPoint($1.coordinate), size: .init())) })
    }

    func closeList() {
        shownList = nil
        selectedID = nil
        reload()
    }

    func move(to coordinate: CLLocationCoordinate2D, meters: Double) {
        cameraRequest = CameraRequest(region: MKCoordinateRegion(center: coordinate, latitudinalMeters: meters, longitudinalMeters: meters))
    }

    // MARK: - Route

    func startRoute(to place: Place, using option: TravelOption, others: [TravelOption]) {
        if !places.contains(place) { places.append(place) }
        selectedID = nil
        route = ActiveRoute(place: place, option: option, options: others)
        fitRoute()
    }

    func switchRoute(to option: TravelOption) {
        route?.option = option
        fitRoute()
    }

    func endRoute() { route = nil }

    private func fitRoute() {
        if let rect = route?.option.polyline.boundingMapRect { fit(rect) }
    }

    /// Moves the map so all of `rect` shows, with room for the controls at the top and bottom.
    private func fit(_ rect: MKMapRect) {
        let room = 400 * MKMapPointsPerMeterAtLatitude(MKMapPoint(x: rect.midX, y: rect.midY).coordinate.latitude)
        cameraRequest = CameraRequest(region: MKCoordinateRegion(
            rect.insetBy(dx: -rect.width * 0.25 - room, dy: -rect.height * 0.35 - room)))
    }

    /// Hands over to Apple Maps for turn-by-turn directions.
    func openInAppleMaps(_ place: Place, mode: TransportMode) {
        let item = MKMapItem(location: CLLocation(latitude: place.latitude, longitude: place.longitude), address: nil)
        item.name = place.name
        item.openInMaps(launchOptions: [MKLaunchOptionsDirectionsModeKey: mode.appleMapsMode])
    }
}

private extension MapModel.Area {
    /// True when this search already found what a new one here would find.
    func covers(_ point: CLLocationCoordinate2D, radius other: Double) -> Bool {
        center.distance(to: point) < radius * 0.5 && other < radius * 1.6 && other > radius * 0.35
    }
}
