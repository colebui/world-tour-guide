import CoreLocation
import Observation
import UIKit

/// Everything the screens share, made once at launch. Views read it with
/// `@Environment(AppModel.self)` and only redraw for the exact values they use.
@Observable
final class AppModel {
    let router = Router()
    let toasts = ToastCenter()
    let settings: AppSettings
    let here: UserLocation
    let account: AccountModel
    let shop: ShopModel
    let tokens: TokenStore
    let saved: SavedStore
    let recents: RecentsStore
    let guides: GuideStore
    let player: NarrationPlayer
    let map: MapModel
    let discover: SuggestionsModel
    let planner: PlannerModel
    let places: any PlacesSource
    let directions: any DirectionsSource
    /// What's hot and what's on, in Discover's city and at single places.
    let heat: HeatStore

    init(settings: AppSettings, here: UserLocation, account: AccountModel, shop: any ShopSource,
         tokens: any TokenSource, saved: SavedStore, recents: RecentsStore, guides: GuideStore,
         places: any PlacesSource, directions: any DirectionsSource, planner: any PlannerSource, now: any NowSource) {
        self.settings = settings
        self.here = here
        self.account = account
        self.shop = ShopModel(source: shop)
        self.tokens = TokenStore(source: tokens)
        self.saved = saved
        self.recents = recents
        self.guides = guides
        self.places = places
        self.directions = directions
        player = NarrationPlayer(speed: settings.narrationSpeed)
        map = MapModel(source: places)
        discover = SuggestionsModel(source: places)
        self.planner = PlannerModel(source: planner)
        heat = HeatStore(source: now)

        discover.onCenterChange = { [heat] center, isClose in heat.show(center, isClose: isClose) }
        here.onMove = { [discover] coordinate in discover.personMoved(to: coordinate) }
        map.onSelect = { [weak self] place in self?.startTiming(place, isCard: true) }
        router.onOpen = { [weak self] place in self?.startTiming(place) }
        guides.isTodayOpen = { [account] in account.isTodayOpen }
        guides.onPaywall = { [router] in if router.sheet == nil { router.sheet = .paywall } }
        self.tokens.onMore = { [guides, heat, map, discover] in
            guides.allow(.limited(.monthly))
            heat.allowSearches()
            map.allowSearches()
            discover.allowSearches()
        }
        player.onFailure = { [toasts] failure in
            guard failure != .freeDaysUsed else { return }   // the paywall is up already
            toasts.show(failure.title, symbol: "exclamationmark.triangle.fill")
        }
        player.onNoVoice = { [toasts] in
            toasts.show("Couldn’t read it aloud. Try again.", symbol: "exclamationmark.triangle.fill")
        }
        if !settings.hasFinishedSetup, !DemoMode.skipsSetup { router.setupPage = .setupWelcome }
        account.onSignedOut = { [weak self] in self?.forgetPerson() }
        account.onDeleting = { WalkMode.shared.endWithoutReport() }
        account.onUnknownPerson = { await AppStoreAccount.tellServer() }
        // Only the card on the map says beforehand what opening a guide costs.
        account.onFreeDay = { [toasts] number in
            Journey.log(.trialDayStarted, number)
            toasts.show(number < AccountModel.freeDays ? "Free day \(number) of \(AccountModel.freeDays) has started"
                                                       : "Your last free day has started", symbol: "sun.max.fill")
        }
    }

    static func live() -> AppModel {
        let app = AppModel(
            settings: AppSettings(),
            here: UserLocation(manager: LocationManager()),
            account: AccountModel(),
            shop: AppStoreShop(),
            tokens: TokenService(),
            saved: SavedStore(backend: FirestoreLists()),
            recents: RecentsStore(),
            guides: GuideStore(source: ContentService(), shelf: GuideShelf(folder: CacheFolder("Guides"))),
            places: PlacesService(),
            directions: DirectionsService(),
            planner: PlannerService(),
            now: NowService())
        #if !targetEnvironment(simulator)   // what happens on a Mac says nothing about people
        Journey.current = JourneyLog(of: app)
        #endif
        return app
    }

    /// Work that makes the first tap fast: the account exists and the server is awake before anyone
    /// needs them. The server falls asleep after about 15 quiet minutes, so this goes on for as long
    /// as the app is open, and wakes it each time someone comes back.
    func start() async {
        if !DemoMode.isOn { Task { await Backend.wakeUp() } }   // first, because it takes longer than the account
        await account.start()
        if let coordinate = here.coordinate { discover.personMoved(to: coordinate) }
        guard !DemoMode.isOn else { return }
        let returns = NotificationCenter.default.notifications(named: UIApplication.willEnterForegroundNotification)
        for await _ in returns.map({ _ in }) { await Backend.wakeUp() }
    }

    /// Someone tapped a place: times how long they wait for its guide. A card shows only the first
    /// words and a photo, and on a day that isn't open yet only what's here already.
    private func startTiming(_ place: Place, isCard: Bool = false) {
        let guide = guides.guide(for: place)
        let hasWords = guide.text?.summary != nil, hasPhoto = !guide.photos.isEmpty
        let isComing = !isCard || account.isTodayOpen
        if hasWords || isComing { Perf.start(.tapToFirstWords, for: place.id, onPhone: hasWords) }
        if hasPhoto || isComing { Perf.start(.tapToPhotos, for: place.id, onPhone: hasPhoto) }
        if !isCard { Perf.start(.tapToGuide, for: place.id, onPhone: guide.isOnPhone) }
    }

    // MARK: - Actions used by more than one screen

    /// Listen, pause or resume. Loads the guide first if needed. `isAutomatic` when nobody asked for it just now.
    func listen(to place: Place, isAutomatic: Bool = false) {
        if player.guide?.id != place.id { Journey.log(isAutomatic ? .listenAutoplayed : .listenTapped) }
        guides.load(place)
        recents.add(place)
        player.listen(to: guides.guide(for: place))
    }

    func toggleFavorite(_ place: Place) {
        let wasFavorite = saved.isFavorite(place.id)
        if saved.toggleFavorite(place) {
            toasts.show("Added to Favorites", symbol: "heart.fill", actionTitle: "Add to list") { [router] in
                router.sheet = .saveTo(place)
            }
        } else if wasFavorite {
            toasts.show("Removed from Favorites", symbol: "heart.slash")
        } else {
            toasts.show("Favorites is full", symbol: "exclamationmark.triangle.fill")
        }
    }

    /// Opens the trip planner, with a question already asked when there's a `prompt`. `places` are
    /// the ones the plan should be about, such as a saved list.
    func openPlanner(prompt: String? = nil, places: [Place] = []) {
        guard !account.needsPlus else { return router.sheet = .paywall }
        if !places.isEmpty { planner.subject = places }
        router.push(.planner(prompt: prompt))
    }

    func askPlanner(_ question: String) {
        planner.ask(question) { [weak self] in await self?.plannerTrip() ?? PlannerTrip(interests: [], places: []) }
    }

    /// What the trip planner should know. It plans with real places: the ones it was asked about,
    /// then saved places in this city, then Discover's suggestions, then whatever is on the map. And
    /// with what's on nearby.
    func plannerTrip() async -> PlannerTrip {
        let interests = settings.interests
        let subject = planner.subject
        if let first = subject.first(where: \.isLocated), !isInCity(first) {
            // A list for another city, where Discover's places are of no use.
            return PlannerTrip(city: await UserLocation.cityName(at: first.coordinate), interests: interests,
                               places: Array(subject.prefix(40)), savedIDs: Set(subject.map(\.id)))
        }
        await discover.loadEnough(interests)
        let savedHere = saved.allPlaces.map(\.place).filter(isInCity)
        let known = subject + savedHere + discover.allPlaces(for: interests) + map.places.filter(isInCity)
        var seen = Set<String>()
        return PlannerTrip(city: discover.city, interests: interests,
                           places: Array(known.filter { seen.insert($0.id).inserted }.prefix(40)),
                           savedIDs: Set((subject + savedHere).map(\.id)),
                           events: heat.events.filter { isInCity($0.place) }.upcoming(at: .now).withoutRepeats())
    }

    // MARK: - Plans and tokens

    /// The App Store has the subscription, but our server hasn't heard of it yet.
    var isPlanOnItsWay: Bool { shop.plan > account.plan }

    /// Gets the prices of what there is to buy. The server says what that is, together with someone's tokens.
    func loadPrices() async {
        guard shop.isOpen else { return }
        if tokens.balance == nil { await tokens.refresh() }
        await shop.load(tokens.balance.map { Array($0.plans.keys) + Array($0.packs.keys) } ?? [])
    }

    func buyTokens(_ offer: Offer, tokens count: Int) async {
        if await shop.buyTokens(offer, tokens: count) { await tokens.waitForMore() }
    }

    /// Someone has subscribed, or their plan is another one now, and our server knows it.
    func planChanged() async {
        if tokens.balance != nil { await tokens.refresh() }
        await heat.allowAreas()
    }

    /// Location is off and no city was picked, so there's nothing to show yet.
    var isLost: Bool { here.isDenied && discover.center == nil }

    /// Close enough to Discover's city to be on a plan for it.
    private func isInCity(_ place: Place) -> Bool {
        guard place.isLocated, let center = discover.center else { return false }
        return center.distance(to: place.coordinate) < 30_000
    }

    /// Takes the map and Discover to a city.
    func explore(_ area: Place) {
        discover.explore(area.coordinate, named: area.address ?? area.name)
        map.focus(on: area)
        showCity()
    }

    /// Takes the map and Discover back to where the person is.
    func returnHome() {
        guard let coordinate = here.coordinate else { return }
        discover.returnHome(to: coordinate, city: here.city)
        map.move(to: coordinate, meters: 1_200)
        showCity()
    }

    /// Search's front page has nothing about a city, so picking one there opens Discover. The pages
    /// behind it, such as Food, do.
    private func showCity() {
        guard router.tab == .search, router.searchPath.isEmpty else { return }
        router.discoverPath = []
        router.tab = .discover
    }

    /// Clears what this phone knows about the person who just left.
    private func forgetPerson() {
        player.stop()
        guides.clear()
        recents.clear()
        planner.reset()
        heat.forgetPerson()
        tokens.forgetPerson()
        map.allowSearches()   // whoever comes next may have tokens
        discover.allowSearches()
        map.endRoute()
        map.closeList()
        router.closePages()
        WalkMode.shared.forgetPerson()
        Journey.current?.startOver()
    }
}
