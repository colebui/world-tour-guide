import CoreLocation
import Observation

/// Everything the screens share, made once at launch. Views read it with
/// `@Environment(AppModel.self)` and only redraw for the exact values they use.
@Observable
final class AppModel {
    let router = Router()
    let toasts = ToastCenter()
    let settings: AppSettings
    let here: UserLocation
    let account: AccountModel
    let subscription: SubscriptionModel
    let saved: SavedStore
    let recents: RecentsStore
    let guides: GuideStore
    let player: NarrationPlayer
    let map: MapModel
    let discover: SuggestionsModel
    let planner: PlannerModel
    let places: any PlacesSource
    /// What's hot and what's on, in Discover's city and at single places.
    let heat: HeatStore

    init(settings: AppSettings, here: UserLocation, account: AccountModel, subscription: SubscriptionModel,
         saved: SavedStore, recents: RecentsStore, guides: GuideStore, places: any PlacesSource,
         planner: any PlannerSource, now: any NowSource) {
        self.settings = settings
        self.here = here
        self.account = account
        self.subscription = subscription
        self.saved = saved
        self.recents = recents
        self.guides = guides
        self.places = places
        player = NarrationPlayer(speed: settings.narrationSpeed)
        map = MapModel(source: places)
        discover = SuggestionsModel(source: places)
        self.planner = PlannerModel(source: planner)
        heat = HeatStore(source: now)

        discover.onCenterChange = { [heat] center in heat.show(center) }
        here.onMove = { [discover] coordinate in discover.personMoved(to: coordinate) }
        guides.onPaywall = { [router] in router.sheet = .paywall }
        account.onSignedOut = { [weak self] in self?.forgetPerson() }
    }

    static func live() -> AppModel {
        AppModel(settings: AppSettings(),
                 here: UserLocation(manager: LocationManager()),
                 account: AccountModel(),
                 subscription: SubscriptionModel(),
                 saved: SavedStore(backend: FirestoreLists()),
                 recents: RecentsStore(),
                 guides: GuideStore(source: ContentService()),
                 places: PlacesService(),
                 planner: PlannerService(),
                 now: NowService())
    }

    /// Work that makes the first tap fast: the account exists before anyone needs it.
    func start() async {
        await account.start()
        if let coordinate = here.coordinate { discover.personMoved(to: coordinate) }
    }

    // MARK: - Actions used by more than one screen

    /// Listen, pause or resume. Loads the guide first if needed.
    func listen(to place: Place) {
        guides.load(place)
        recents.add(place)
        player.listen(to: guides.guide(for: place))
    }

    func toggleFavorite(_ place: Place) {
        if saved.toggleFavorite(place) {
            toasts.show("Added to Favorites", symbol: "heart.fill", actionTitle: "Add to list") { [router] in
                router.sheet = .saveTo(place)
            }
        } else {
            toasts.show("Removed from Favorites", symbol: "heart.slash")
        }
    }

    func openPlanner(prompt: String? = nil) {
        if account.needsPlus { router.sheet = .paywall } else { router.push(.planner(prompt: prompt)) }
    }

    /// What the trip planner should know: saved places in this city first, then Discover's
    /// suggestions, then whatever is on the map.
    func plannerTrip() -> PlannerTrip {
        let interests = settings.interests
        let savedHere = saved.allPlaces.map(\.place).filter { place in
            guard place.isLocated, let center = discover.center else { return false }
            return center.distance(to: place.coordinate) < 30_000
        }
        var seen = Set<String>()
        let places = (savedHere + discover.allPlaces(for: interests) + map.places).filter { seen.insert($0.id).inserted }
        return PlannerTrip(city: discover.city, interests: interests, places: Array(places.prefix(40)),
                           savedIDs: Set(savedHere.map(\.id)))
    }

    /// Takes the map and Discover to a city.
    func explore(_ area: Place) {
        discover.explore(area.coordinate, named: area.address ?? area.name)
        map.focus(on: area)
    }

    /// Clears what this phone knows about the person who just left.
    private func forgetPerson() {
        player.stop()
        guides.clear()
        recents.clear()
        planner.reset()
        WalkMode.shared.forgetPerson()
    }
}
