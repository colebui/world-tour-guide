import CoreLocation
import SwiftUI

enum AppTab: String, Hashable, CaseIterable { case map, discover, saved, search }

/// Something that can be pushed inside a tab.
enum Route: Hashable {
    /// `source` is the ID of the card that was tapped, so the page can zoom out of it.
    case place(Place, source: String?)
    case list(UUID)
    case interest(Interest)
    case planner(prompt: String?)
    case hotPlaces
    case events
}

/// A sheet shown over the whole app.
enum AppSheet: Identifiable, Hashable {
    case settings
    case player
    case paywall
    case tokens
    case saveTo(Place)
    case directions(Place, preferred: TransportMode = .walk)
    case cityPicker
    case nearbyAlerts
    case event(LocalEvent)

    var id: String {
        switch self {
        case .settings: "settings"
        case .player: "player"
        case .paywall: "paywall"
        case .tokens: "tokens"
        case .saveTo(let place): "save-\(place.id)"
        case .directions(let place, _): "directions-\(place.id)"
        case .cityPicker: "city"
        case .nearbyAlerts: "nearby"
        case .event(let event): "event-\(event.id)"
        }
    }
}

/// What to do as soon as a place opens, for example from a notification button.
enum PlaceAction: Hashable {
    case listen
    case directions(TransportMode)
}

/// Where the app is. Created before any view exists, so a notification that launches the app can
/// call `open(...)` straight away: the request waits here until the tabs appear and read it.
@Observable
final class Router {
    var tab: AppTab = .map
    var mapPath: [Route] = [] { willSet { log(.map, from: mapPath, to: newValue) } }
    var discoverPath: [Route] = [] { willSet { log(.discover, from: discoverPath, to: newValue) } }
    var savedPath: [Route] = [] { willSet { log(.saved, from: savedPath, to: newValue) } }
    var searchPath: [Route] = [] { willSet { log(.search, from: searchPath, to: newValue) } }
    var sheet: AppSheet? {
        willSet {
            guard newValue != sheet else { return }
            if sheet != nil { Journey.log(.screenClosed) }
            if let newValue { Journey.log(newValue.opening) }
        }
    }
    /// First-run setup covers everything else. Nil once it's over.
    @ObservationIgnored var setupPage: Journey.Screen?

    /// Called when a place is tapped anywhere.
    @ObservationIgnored var onOpen: ((Place) -> Void)?

    /// An action waiting for its place's page to appear.
    private(set) var pendingAction: (placeID: String, action: PlaceAction)?
    /// Goes up whenever a place opens. A screen that covers the tabs with something other than `sheet`
    /// puts it away then, or the place would open behind it.
    private(set) var openings = 0

    /// Opens a place's guide in the current tab, or in `tab` when given.
    func open(_ place: Place, source: String? = nil, action: PlaceAction? = nil, in tab: AppTab? = nil,
              from origin: Journey.Detail? = nil) {
        let origin = origin ?? self.origin(of: source)
        closePlannersKeyboard()
        if let tab { self.tab = tab }
        sheet = nil
        openings += 1
        pendingAction = action.map { (place.id, $0) }   // none left over from a page that never came up
        // Opening the page that's already on top would push a duplicate.
        if case .place(let top, _)? = path(for: self.tab).last, top == place { return }
        onOpen?(place)
        Journey.log(.placeOpened, origin)
        push(.place(place, source: source))
    }

    /// Opens a guide when only the ID and name are known (notifications). The coordinate and types
    /// are optional: without them the page still works, minus distance and directions.
    func open(placeID: String, name: String, coordinate: CLLocationCoordinate2D? = nil,
              types: [String] = [], action: PlaceAction? = nil) {
        let place = Place(id: placeID, name: name,
                          coordinate: coordinate ?? CLLocationCoordinate2D(latitude: 0, longitude: 0),
                          types: types)
        open(place, action: action, in: .map, from: .alert)
    }

    func push(_ route: Route) {
        switch tab {
        case .map: mapPath.append(route)
        case .discover: discoverPath.append(route)
        case .saved: savedPath.append(route)
        case .search: searchPath.append(route)
        }
    }

    /// Goes back to the bare map, for example to show a route.
    func showMap() {
        closePlannersKeyboard()
        sheet = nil
        mapPath = []
        tab = .map
    }

    /// Shows a list in the Saved tab.
    func showList(_ id: UUID) {
        closePlannersKeyboard()
        savedPath = [.list(id)]
        tab = .saved
    }

    /// Leaves every page, in every tab. Sheets stay.
    func closePages() {
        mapPath = []
        discoverPath = []
        savedPath = []
        searchPath = []
    }

    /// Hands a page its waiting action, once.
    func takeAction(for placeID: String) -> PlaceAction? {
        guard let pending = pendingAction, pending.placeID == placeID else { return nil }
        pendingAction = nil
        return pending.action
    }

    /// The trip planner is on screen, with its text field at the bottom.
    var isPlanning: Bool { if case .planner? = path(for: tab).last { true } else { false } }

    /// Before leaving the planner, while it's still the page on screen: iOS 27 can put its text field behind the
    /// keyboard if that was open when something else covered the page.
    private func closePlannersKeyboard() {
        if isPlanning { UIApplication.shared.closeKeyboard() }
    }

    func path(for tab: AppTab) -> [Route] {
        switch tab {
        case .map: mapPath
        case .discover: discoverPath
        case .saved: savedPath
        case .search: searchPath
        }
    }

    // MARK: - For the journey

    /// What the person looks at.
    var screen: Journey.Screen { setupPage ?? sheet?.screen ?? path(for: tab).last?.screen ?? tab.screen }

    /// Runs before the change, so the step is on the screen where someone tapped, or on the one that closes.
    private func log(_ tab: AppTab, from old: [Route], to new: [Route]) {
        if new.count >= old.count {
            if new.last != old.last { new.last?.logOpening() }
        } else if tab == self.tab {
            Journey.log(.screenClosed)
        }
    }

    /// The card a place was opened from, or else the button. `source` begins with the group of the card.
    private func origin(of source: String?) -> Journey.Detail {
        switch source?.prefix(while: { $0 != "/" && $0 != "-" }) {
        case "preview": .card
        case "hot": .hot
        case "result": .result
        case "recent", "search": .recent
        case "list": .list
        case "plan": .plan
        case nil:
            switch sheet {
            case .event: .event
            case .player: .player
            default: tab == .search ? .suggestion : .route
            }
        default: .interest   // a row of Discover, or the page behind it
        }
    }
}
