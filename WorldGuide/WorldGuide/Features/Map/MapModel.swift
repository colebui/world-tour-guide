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
    /// Why the places here didn't load.
    private(set) var problem: String?
    /// Why there's nothing to see here, when nothing went wrong.
    private(set) var notice: Notice?
    /// Which kind of place to show. Nil means sights.
    private(set) var filter: Interest?
    var selectedID: String? {
        didSet { if selectedID != oldValue, let selectedPlace { onSelect?(selectedPlace) } }
    }
    /// Called when a pin is tapped.
    @ObservationIgnored var onSelect: ((Place) -> Void)?
    var showsSatellite = false
    private(set) var route: ActiveRoute?
    /// A list being shown on its own, for example "Lisbon plan".
    private(set) var shownList: ShownList?
    /// Set to move the map. The map screen clears it once it has moved.
    var cameraRequest: CameraRequest? {
        didSet { if let cameraRequest { sentTo = cameraRequest.region } }
    }

    enum Notice { case tooFarOut, nothingHere }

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
    /// Where the app itself moved the map last.
    @ObservationIgnored private var sentTo: MKCoordinateRegion?
    @ObservationIgnored private var waitTask: Task<Void, Never>?
    /// Areas asked about so far, so panning back costs nothing.
    @ObservationIgnored private var areas: [Area] = []
    /// False until the first pins have been asked for.
    @ObservationIgnored private var hasBegun = false
    /// The area whose places belong on the map now, and the last one whose places got there.
    @ObservationIgnored private var wanted: Area?
    @ObservationIgnored private var pinned: Area?

    /// A part of the map and the places found there.
    private final class Area {
        let center: CLLocationCoordinate2D
        let radius: Double
        let filter: Interest?
        /// Nil while the answer is on its way.
        var places: [Place]?

        init(center: CLLocationCoordinate2D, radius: Double, filter: Interest?) {
            self.center = center
            self.radius = radius
            self.filter = filter
        }

        /// True when this area's places are what a search around `point` would find.
        func covers(_ point: CLLocationCoordinate2D, radius other: Double) -> Bool {
            let distance = center.distance(to: point)
            // A short answer means those are all the places there are, so it also holds for any part. The backend leaves
            // closed places out of the 20 it finds, so 19 can still mean there are many more.
            if let places, places.count < PlacesService.mostPins / 2, distance + other <= radius { return true }
            return distance < radius * 0.5 && other < radius * 1.6 && other > radius * 0.35
        }
    }

    init(source: any PlacesSource) { self.source = source }

    var visibleRegion: MKCoordinateRegion? { region }

    /// The pins in the middle of the map come first: those get tapped most.
    func nearestFirst(_ places: [Place]) -> [Place] {
        guard let center = region?.center else { return places }
        return places.sorted { center.distance(to: $0.coordinate) < center.distance(to: $1.coordinate) }
    }

    // MARK: - Pins

    /// Asks for the first pins while the map is still being set up, and says where it should start.
    /// `size` is the map's own: a region of the same shape is what it will show, so once it's there
    /// it needn't ask for more. Nil when it's too early, or when something else is on the map already.
    func begin(at coordinate: CLLocationCoordinate2D?, size: CGSize) -> MKCoordinateRegion? {
        guard !hasBegun, let coordinate, size.width > 0, size.height > 0, places.isEmpty, cameraRequest == nil else { return nil }
        region = MKCoordinateRegion(center: coordinate, latitudinalMeters: 1_200 * size.height / size.width, longitudinalMeters: 1_200)
        search()
        return region
    }

    /// True when someone has moved the map or zoomed, going by where it comes to rest now. Ask before `cameraSettled`.
    /// MapKit's own answer, `positionedByUser`, is also true after `begin` and when the phone is turned.
    func isMoved(to spot: MKCoordinateRegion) -> Bool {
        guard let region else { return false }
        return ![region, sentTo].contains { $0.map(spot.looksLike) ?? false }
    }

    /// The map came to rest somewhere: show what's there.
    func cameraSettled(on region: MKCoordinateRegion) {
        self.region = region
        search(after: .milliseconds(350))
    }

    func setFilter(_ interest: Interest?) {
        filter = interest
        selectedID = nil
        shownList = nil
        route = nil
        search()
    }

    func reload() {
        problem = nil
        search()
    }

    /// Shows the places in view: at once when this area is known, otherwise after asking for them.
    /// `delay` leaves out the spots a moving map only passes.
    private func search(after delay: Duration = .zero) {
        waitTask?.cancel()
        wanted = nil
        isLoading = false
        notice = nil
        // A list or a route has the map to itself.
        guard let region, shownList == nil, route == nil else { return problem = nil }
        // Zoomed out past a city there's nothing useful to pin.
        guard region.span.latitudeDelta < 1.5 else {
            problem = nil
            if !places.contains(where: { region.contains($0.coordinate) }) { notice = .tooFarOut }
            return
        }
        let radius = min(max(region.span.latitudeDelta * 111_000 / 2, 300), 5_000)
        if let area = areas.last(where: { $0.filter == filter && $0.covers(region.center, radius: radius) }) {
            wanted = area
            if area.places == nil { isLoading = true } else { pin(area) }
            return
        }
        let area = Area(center: region.center, radius: radius, filter: filter)
        if !hasBegun { return ask(about: area) }   // the first pins shouldn't wait
        waitTask = Task {
            try? await Task.sleep(for: delay)
            if !Task.isCancelled { ask(about: area) }
        }
    }

    /// Runs to the end even when the map moves on: the answer is paid for, and kept for coming back.
    private func ask(about area: Area) {
        hasBegun = true
        areas.append(area)
        if areas.count > 40 { areas.removeFirst() }
        wanted = area
        isLoading = true
        Task {
            do {
                area.places = try await source.pins(for: area.filter, around: area.center, radius: area.radius)
                if wanted === area { pin(area) }
            } catch {
                Logger.network.error("pins: \(error.localizedDescription, privacy: .public)")
                Perf.cancel(.launchToPins)
                areas.removeAll { $0 === area }
                guard wanted === area else { return }
                Journey.log(.mapPlacesFailed)
                isLoading = false
                problem = error.whyNoPlaces
                if pinned?.filter != area.filter { places = [] }   // another filter's pins
            }
        }
    }

    private func pin(_ area: Area) {
        var found = area.places ?? []
        if found.isEmpty { Perf.cancel(.launchToPins) } else { Perf.finish(.launchToPins) }
        Journey.logOnce(found.isEmpty ? .mapNothingHere : .mapPlacesShown)
        pinned = area
        isLoading = false
        problem = nil
        // Keep the selected pin, even if it isn't one of this area's results.
        if let selectedPlace, !found.contains(selectedPlace) { found.append(selectedPlace) }
        if found != places { places = found }
        if found.isEmpty { notice = .nothingHere }
    }

    // MARK: - Moving

    /// Puts a place on the map, selected.
    func focus(on place: Place) {
        guard place.isLocated else { return }
        if route?.place != place { route = nil }   // the way there can stay
        if place.isArea {
            selectedID = nil
            shownList = nil
            move(to: place.coordinate, meters: 5_000)
        } else {
            if shownList?.places.contains(place) == false { shownList = nil }
            if !places.contains(place) { places.append(place) }
            selectedID = place.id
            move(to: place.coordinate, meters: 900)
        }
    }

    /// Shows just these places, all in view, until `closeList()`.
    func show(_ list: [Place], named name: String) {
        let list = list.filter(\.isLocated)
        guard !list.isEmpty else { return }
        selectedID = nil
        route = nil
        shownList = ShownList(name: name, places: list)
        places = list
        search()   // which only tidies up, now that there's a list
        fit(list.reduce(MKMapRect.null) { $0.union(MKMapRect(origin: MKMapPoint($1.coordinate), size: .init())) }, margin: 400)
    }

    func closeList() {
        guard shownList != nil else { return }
        shownList = nil
        selectedID = nil
        places = []
        search()
    }

    func move(to coordinate: CLLocationCoordinate2D, meters: Double) {
        // It's about the spot the map leaves now. A map that's there already doesn't move, and nothing would bring it back.
        if let region, !region.contains(coordinate) { notice = nil }
        cameraRequest = CameraRequest(region: MKCoordinateRegion(center: coordinate, latitudinalMeters: meters, longitudinalMeters: meters))
    }

    /// Brings the chosen place or the route back into the free part of the map, after the phone was turned.
    func showChosenAgain() {
        if route != nil { fitRoute() } else if let selectedPlace { move(to: selectedPlace.coordinate, meters: 900) }
    }

    // MARK: - Route

    func startRoute(to place: Place, using option: TravelOption, others: [TravelOption]) {
        if !places.contains(place) { places.append(place) }
        selectedID = nil
        route = ActiveRoute(place: place, option: option, options: others)
        search()   // which only tidies up, now that there's a route
        fitRoute()
    }

    func switchRoute(to option: TravelOption) {
        route?.option = option
        fitRoute()
    }

    func endRoute() {
        guard route != nil else { return }
        route = nil
        search()
    }

    private func fitRoute() {
        if let rect = route?.option.polyline.boundingMapRect { fit(rect, margin: 70) }   // a short walk fills the map too
    }

    /// Moves the map so all of `rect` shows, with room for the controls at the top and bottom and at
    /// least `margin` meters around it.
    private func fit(_ rect: MKMapRect, margin: Double) {
        guard !rect.isNull else { return }
        let room = margin * MKMapPointsPerMeterAtLatitude(MKMapPoint(x: rect.midX, y: rect.midY).coordinate.latitude)
        let padded = rect.insetBy(dx: -rect.width * 0.25 - room, dy: -rect.height * 0.35 - room)
        cameraRequest = CameraRequest(region: MKCoordinateRegion(padded.intersection(.world)))
    }

    /// Hands over to Apple Maps for turn-by-turn directions.
    func openInAppleMaps(_ place: Place, mode: TransportMode) {
        Journey.log(.routeMapsOpened)
        let item = MKMapItem(location: CLLocation(latitude: place.latitude, longitude: place.longitude), address: nil)
        item.name = place.name
        item.openInMaps(launchOptions: [MKLaunchOptionsDirectionsModeKey: mode.appleMapsMode])
    }
}

private extension MKCoordinateRegion {
    func contains(_ point: CLLocationCoordinate2D) -> Bool {
        abs(point.latitude - center.latitude) <= span.latitudeDelta / 2
            && abs(point.longitude - center.longitude) <= span.longitudeDelta / 2
    }

    /// About the same part of the map. A message above it shifts the map by up to a seventh of its height. On a turned
    /// phone it shows more in one direction and less in the other, while zooming changes both alike.
    func looksLike(_ other: MKCoordinateRegion) -> Bool {
        let height = span.latitudeDelta / other.span.latitudeDelta, width = span.longitudeDelta / other.span.longitudeDelta
        return abs(center.latitude - other.center.latitude) < max(span.latitudeDelta, other.span.latitudeDelta) * 0.2
            && abs(center.longitude - other.center.longitude) < max(span.longitudeDelta, other.span.longitudeDelta) * 0.2
            && max(height, width) > 0.67 && min(height, width) < 1.5
    }
}
