import CoreLocation
import MapKit
import Observation
import OSLog
import SwiftUI

/// The map's pins, the selected place and the route on screen.
///
/// The well-known places in view come by themselves, because they cost nothing. Google is only asked for more after a
/// tap: on "Search this area", or on a chip with a kind of place of which few are well known.
@Observable
final class MapModel {
    private(set) var places: [Place] = []
    private(set) var status: Status?
    /// Why the places here didn't load.
    private(set) var problem: PlacesProblem?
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
        didSet {
            guard let cameraRequest else { return }
            sentTo = cameraRequest.region
            // After a failure, a tap on the arrow should ask again, even if the map is there already and stays.
            if problem != nil, onlyRoomHasChanged {
                region = lookedAt
                look()
            }
        }
    }

    /// What's going on with the places in view, when it isn't clear from the pins.
    enum Status {
        /// The well-known ones are on their way.
        case loading
        /// Google could be asked for more.
        case canSearch
        case searching
        case tooFarOut
        /// Not even Google has any.
        case nothingHere
    }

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
    /// How much longer each pause gets, for tests.
    @ObservationIgnored private let step: Duration
    @ObservationIgnored private var region: MKCoordinateRegion?
    /// Where the app itself moved the map last.
    @ObservationIgnored private var sentTo: MKCoordinateRegion?
    /// What the map showed when the app last looked for places there.
    @ObservationIgnored private var lookedAt: MKCoordinateRegion?
    @ObservationIgnored private var waitTask: Task<Void, Never>?
    /// The part in view whose places belong on the map. Nil when something else has the map to itself.
    @ObservationIgnored private var view: Area?
    /// The first one there was.
    @ObservationIgnored private var home: Area?
    /// What has been asked about so far, so panning back costs nothing.
    @ObservationIgnored private var known: [Area] = []
    @ObservationIgnored private var searched: [Area] = []
    /// Which kind the pins on the map are.
    @ObservationIgnored private var pinnedFilter: Interest?
    /// A chip was tapped, and it isn't clear yet if enough places of that kind are known.
    @ObservationIgnored private var isAnsweringChip = false

    private static let mostKnown = 30
    /// With fewer places than this, there should be more to find.
    private static let few = 6
    /// More pins would hide each other, and the map.
    private static let mostPins = 60

    /// A part of the map, and what was found there: the well-known places, or Google's.
    private final class Area {
        let center: CLLocationCoordinate2D
        let radius: Double
        let filter: Interest?
        /// How many places an answer can have.
        let most: Int
        /// The last answer stays while this is asked about again.
        var answer = Answer.notAsked
        var pause = RetryPause()
        /// Someone has tapped the chip, and here are only a few of that kind so far. Asking for the rest doesn't wait for the
        /// pause then, and Google waits for the answer.
        var isDue = false

        enum Answer { case notAsked, onItsWay, here(KnownPlaces), failed(PlacesProblem) }

        init(center: CLLocationCoordinate2D, radius: Double, filter: Interest?, most: Int) {
            self.center = center
            self.radius = radius
            self.filter = filter
            self.most = most
        }

        var places: [Place]? { if case .here(let found) = answer { found.places } else { nil } }
        var isPart: Bool { if case .here(let found) = answer { found.isPart } else { false } }
        var problem: PlacesProblem? { if case .failed(let problem) = answer { problem } else { nil } }
        var isOpen: Bool { places == nil && problem == nil }
        var isLoading: Bool { if case .onItsWay = answer { true } else { isDue } }

        /// True when these are the places that asking about `view` would find.
        func covers(_ view: Area) -> Bool {
            guard filter == view.filter else { return false }
            let distance = center.distance(to: view.center)
            // A short answer means those are all the places there are, so it also holds for any part. The backend leaves
            // closed places out of the 20 Google finds, so 19 can still mean there are many more.
            if let places, !isPart, places.count < most / 2, distance + view.radius <= radius { return true }
            return distance < radius * 0.5 && view.radius < radius * 1.6 && view.radius > radius * 0.35
        }

        func touches(_ view: Area) -> Bool { filter == view.filter && center.distance(to: view.center) < radius + view.radius }
    }

    init(source: any PlacesSource, step: Duration = RetryPause.step) {
        self.source = source
        self.step = step
    }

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
        guard home == nil, let coordinate, size.width > 0, size.height > 0, places.isEmpty, cameraRequest == nil else { return nil }
        region = MKCoordinateRegion(center: coordinate, latitudinalMeters: 1_200 * size.height / size.width, longitudinalMeters: 1_200)
        look()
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
        // That isn't a move, or the card about a failure could come and go without end.
        if problem != nil, onlyRoomHasChanged { return }
        look(after: .milliseconds(350))
    }

    /// A tap on a chip.
    func setFilter(_ interest: Interest?) {
        filter = interest
        selectedID = nil
        shownList = nil
        route = nil
        isAnsweringChip = interest != nil
        // With only a few that came in part, our backend is asked for the rest before Google, which takes tokens.
        if interest?.isSight == true {
            for area in known where area.filter == interest && area.isPart && (area.places?.count ?? 0) < Self.few { area.isDue = true }
        }
        look()
    }

    /// Asks Google about what's in view. That takes tokens, so only a tap may lead here.
    func searchHere() {
        guard let view else { return }
        searched.removeAll { $0.problem != nil }
        guard !searched.contains(where: { $0.covers(view) }) else { return }
        problem = nil
        let area = Area(center: view.center, radius: view.radius, filter: view.filter, most: PlacesService.mostPins)
        searched = searched.suffix(39) + [area]
        ask(about: area) { [source] in
            KnownPlaces(places: try await source.pins(for: area.filter, around: area.center, radius: area.radius))
        }
    }

    /// Asks again for what didn't come.
    func reload() {
        problem = nil
        if onlyRoomHasChanged { region = lookedAt }   // the card goes, and the map gets its room back
        look()   // which forgets the searches that failed somewhere else
        if searched.contains(where: { $0.problem != nil }) { searchHere() }
    }

    /// There are tokens again, so nothing should say that there aren't any.
    func allowSearches() {
        guard problem == .limited(.monthly) else { return }
        problem = nil
        searched.removeAll { $0.problem != nil }
        look()
    }

    /// Shows the places in view: at once when they're known, otherwise after asking for them.
    /// `delay` leaves out the spots a moving map only passes.
    private func look(after delay: Duration = .zero) {
        waitTask?.cancel()
        known.removeAll { if case .notAsked = $0.answer { true } else { $0.problem != nil } }
        view = nil
        status = nil
        lookedAt = region
        // A list or a route has the map to itself. Later, and maybe elsewhere, nobody is waiting for what a chip should show.
        if shownList != nil || route != nil { isAnsweringChip = false }
        guard let region, shownList == nil, route == nil else { return problem = nil }
        // Zoomed out past a city there's nothing useful to pin.
        guard region.span.latitudeDelta < 1.5 else {
            problem = nil
            if !places.contains(where: { region.contains($0.coordinate) }) { status = .tooFarOut }
            return
        }
        let view = Area(center: region.center, radius: min(max(region.span.latitudeDelta * 111_000 / 2, 300), 5_000),
                        filter: filter, most: Self.mostKnown)
        self.view = view
        searched.removeAll { $0.problem != nil && !$0.covers(view) }
        let area = bestKnown(for: view) ?? view
        if area === view { known = known.suffix(39) + [view] }
        // What's missing somewhere is asked for again, but not at every stop.
        if area === view || area.isPart && (area.isDue || area.pause.isOver(step)) {
            if home == nil {
                askForKnown(in: area)   // the first pins shouldn't wait
            } else {
                waitTask = Task {
                    try? await Task.sleep(for: delay)
                    if !Task.isCancelled { askForKnown(in: area) }
                }
            }
        }
        home = home ?? view
        searchIfFew()
        arrange()
    }

    /// True when just a card has come or gone since the app last looked for places. Where the app has sent the map, MapKit fits
    /// that into the room there is, and comes to rest again. After someone's own move, it doesn't.
    private var onlyRoomHasChanged: Bool {
        guard let sentTo, let lookedAt, let region else { return false }
        return lookedAt.isFit(for: sentTo) && region.isFit(for: sentTo)
    }

    /// What's known about the well-known places in view. That's the last whole answer, or else one that lacks something, or
    /// else the question that's on its way.
    private func bestKnown(for view: Area) -> Area? {
        let areas = known.filter { $0.covers(view) }
        return areas.last { $0.places != nil && !$0.isPart } ?? areas.last { $0.places != nil } ?? areas.last
    }

    private func askForKnown(in area: Area) {
        ask(about: area) { [source] in
            try await source.known(for: area.filter, around: area.center, radius: area.radius, most: area.most)
        }
    }

    /// Runs to the end even when the map moves on: the answer is kept for coming back.
    private func ask(about area: Area, _ question: @escaping () async throws -> KnownPlaces) {
        let isFirst = area.places == nil
        if isFirst { area.answer = .onItsWay }
        area.pause.begin()
        arrange()
        Task {
            do {
                area.answer = .here(try await question())
            } catch {
                Logger.network.error("pins: \(error.localizedDescription, privacy: .public)")
                if isFirst {
                    area.answer = .failed(PlacesProblem(error))
                    if let view, area.covers(view) { Journey.log(.mapPlacesFailed) }
                }
            }
            area.pause.end()
            area.isDue = false
            searchIfFew()
            arrange()
        }
    }

    /// After a tap on a chip: asks Google too, unless enough places of that kind are known.
    private func searchIfFew() {
        guard isAnsweringChip, let view, let kind = view.filter else { return }
        let known = bestKnown(for: view)
        if kind.isSight, known?.isOpen == true || known?.isDue == true { return }   // asked again when those are here
        isAnsweringChip = false
        if !kind.isSight || (known?.places?.count ?? 0) < Self.few { searchHere() }
    }

    /// Puts what has been found for the part in view on the map.
    private func arrange() {
        guard let view else { return }
        let known = bestKnown(for: view), search = searched.last { $0.covers(view) }
        let isWaiting = known?.isOpen == true || search?.isOpen == true

        // Until there's an answer the last message stays, or it would flash with every move.
        if let latest = search == nil ? known?.problem : search?.problem { problem = latest } else if !isWaiting { problem = nil }

        // Keeps the selected pin, even if it isn't one of the results. What Google knows about a place is newer, but its pins have
        // no rating, and a place from Discover can have one.
        let google = searched.reversed().filter { $0.touches(view) }.flatMap { $0.places ?? [] }
        var found = [selectedPlace].compactMap(\.self).map { chosen in
            chosen.rating == nil ? google.first { $0 == chosen } ?? chosen : chosen
        } + google
        found += known?.places ?? (pinnedFilter == view.filter ? places : [])
        // Where some are missing, a closer look may have brought them.
        if known?.isPart == true { found += self.known.reversed().filter { $0.touches(view) }.flatMap { $0.places ?? [] } }
        // The pins of another kind can stay as long.
        if !found.isEmpty || !isWaiting {
            var seen = Set<String>()
            found = Array(found.filter { seen.insert($0.id).inserted }.prefix(Self.mostPins))
            pinnedFilter = view.filter
            if found != places { places = found }
        }

        // Someone who just opened the map gets a calm one, unless there's little on it.
        let isElsewhere = view.filter != nil || home?.covers(view) == false
        status = if case .onItsWay? = search?.answer {
            .searching
        } else if search == nil, !isAnsweringChip, isElsewhere || known?.isOpen == false && (known?.places?.count ?? 0) < Self.few {
            .canSearch
        } else if known?.isLoading == true {
            .loading
        } else if found.isEmpty, search?.places != nil {
            .nothingHere
        } else {
            nil
        }

        if known?.places?.isEmpty == false || search?.places?.isEmpty == false {
            Perf.finish(.launchToPins)
            Journey.logOnce(.mapPlacesShown)
        } else if !isWaiting {
            Perf.cancel(.launchToPins)
            if problem == nil { Journey.logOnce(.mapNothingHere) }
        }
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
            if let pin = places.firstIndex(of: place) {
                if place.rating != nil { places[pin] = place }   // from Discover, and the pins here have none
            } else {
                places.append(place)
            }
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
        look()   // which only tidies up, now that there's a list
        fit(list.reduce(MKMapRect.null) { $0.union(MKMapRect(origin: MKMapPoint($1.coordinate), size: .init())) }, margin: 400)
    }

    func closeList() {
        guard shownList != nil else { return }
        shownList = nil
        selectedID = nil
        places = []
        look()
    }

    func move(to coordinate: CLLocationCoordinate2D, meters: Double) {
        // It's about the spot the map leaves now. A map that's there already doesn't move, and nothing would bring it back.
        if let region, !region.contains(coordinate) { status = nil }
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
        look()   // which only tidies up, now that there's a route
        fitRoute()
    }

    func switchRoute(to option: TravelOption) {
        route?.option = option
        fitRoute()
    }

    func endRoute() {
        guard route != nil else { return }
        route = nil
        look()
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

    /// About the same part of the map. What comes and goes at its edges shifts it by up to a seventh of its height. On a
    /// turned phone it shows more in one direction and less in the other, while zooming changes both alike.
    func looksLike(_ other: MKCoordinateRegion) -> Bool {
        let height = span.latitudeDelta / other.span.latitudeDelta, width = span.longitudeDelta / other.span.longitudeDelta
        return abs(center.latitude - other.center.latitude) < max(span.latitudeDelta, other.span.latitudeDelta) * 0.2
            && abs(center.longitude - other.center.longitude) < max(span.longitudeDelta, other.span.longitudeDelta) * 0.2
            && max(height, width) > 0.67 && min(height, width) < 1.5
    }

    /// What MapKit makes of `asked`: the same middle, and just as much in the direction that has less room.
    func isFit(for asked: MKCoordinateRegion) -> Bool {
        let height = span.latitudeDelta / asked.span.latitudeDelta, width = span.longitudeDelta / asked.span.longitudeDelta
        return abs(center.latitude - asked.center.latitude) < asked.span.latitudeDelta * 0.02
            && abs(center.longitude - asked.center.longitude) < asked.span.longitudeDelta * 0.02
            && 0.9...1.1 ~= min(height, width)
    }
}
