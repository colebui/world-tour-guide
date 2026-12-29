import SwiftUI

/// The tab bar, the now-playing bar above it, and the sheets any screen can open.
struct RootView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        @Bindable var router = app.router
        TabView(selection: $router.tab.onPick { Journey.log(.tabTapped, $0) }) {
            Tab("Map", systemImage: "map.fill", value: AppTab.map) {
                TabRoot(path: $router.mapPath) { MapScreen() }
            }
            Tab("Discover", systemImage: "sparkles", value: AppTab.discover) {
                TabRoot(path: $router.discoverPath) { DiscoverView() }
            }
            Tab("Saved", systemImage: "heart.fill", value: AppTab.saved) {
                TabRoot(path: $router.savedPath) { SavedView() }
            }
            Tab(value: AppTab.search, role: .search) {
                TabRoot(path: $router.searchPath) { SearchView() }
            }
        }
        .tabViewStyle(.sidebarAdaptable)
        .solidTitleBar()
        .tabBarMinimizeBehavior(.onScrollDown)
        .tabViewBottomAccessory(isEnabled: app.player.guide != nil && !router.isPlanning) { NowPlayingBar() }
        .overlay { ToastOverlay() }
        .sheet(item: $router.sheet) { SheetContent(sheet: $0).solidTitleBar() }
        .fullScreenCover(isPresented: .constant(needsSetup)) { SetupView() }
        .onChange(of: app.account.needsPlus) { _, needsPlus in
            if needsPlus { Journey.logOnce(.trialUsedUp) } else { app.guides.unlock() }
        }
        .onChange(of: app.account.plan) { Task { await app.planChanged() } }
        // Midnight, also when it passed while the app wasn't on screen.
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.significantTimeChangeNotification)) { _ in
            app.guides.closeWhatIsOver()
        }
        .onChange(of: scenePhase) { before, phase in
            if phase == .background || before == .background { app.heat.stopAsking() }
            if phase == .active { app.heat.refresh() }   // after a night, "tonight" is another day
        }
        .sensoryFeedback(.selection, trigger: router.tab)
    }

    private var needsSetup: Bool { !app.settings.hasFinishedSetup && !DemoMode.skipsSetup }
}

/// A tab's own navigation, with the pages every tab can push.
private struct TabRoot<Content: View>: View {
    @Binding var path: [Route]
    @ViewBuilder var content: () -> Content
    @Namespace private var zoom

    var body: some View {
        NavigationStack(path: $path) {
            content()
                .navigationDestination(for: Route.self) { route in
                    switch route {
                    case .place(let place, let source):
                        PlacePage(place: place).zoomsOut(of: source, in: zoom)
                    case .list(let id):
                        ListDetailView(listID: id)
                    case .interest(let interest):
                        InterestPage(interest: interest)
                    case .planner(let prompt):
                        PlannerView(prompt: prompt)
                    case .hotPlaces:
                        HotPlacesPage()
                    case .events:
                        EventsPage()
                    }
                }
        }
        .environment(\.zoomNamespace, zoom)
    }
}

private struct SheetContent: View {
    let sheet: AppSheet

    var body: some View {
        switch sheet {
        case .settings: SettingsView()
        case .player: PlayerView()
        case .paywall: PaywallView()
        case .tokens: NavigationStack { TokensPage().toolbar { CloseButton() } }
        case .saveTo(let place): SaveToListView(place: place)
        case .directions(let place, let mode): DirectionsSheet(place: place, preferred: mode)
        case .cityPicker: CityPicker()
        case .nearbyAlerts: NavigationStack { NearbyAlertsSettingsView().toolbar { CloseButton() } }
        case .event(let event): EventSheet(event: event)
        }
    }
}

// MARK: - Zooming from a card into its page

extension EnvironmentValues {
    @Entry var zoomNamespace: Namespace.ID?
}

extension View {
    /// Marks a card as the place a page grows out of. `id` must be the route's `source`.
    func zoomSource(_ id: String) -> some View { modifier(ZoomSource(id: id)) }

    @ViewBuilder
    fileprivate func zoomsOut(of source: String?, in namespace: Namespace.ID) -> some View {
        if let source { navigationTransition(.zoom(sourceID: source, in: namespace)) } else { self }
    }
}

private struct ZoomSource: ViewModifier {
    let id: String
    @Environment(\.zoomNamespace) private var namespace

    func body(content: Content) -> some View {
        if let namespace { content.matchedTransitionSource(id: id, in: namespace) } else { content }
    }
}

/// A place that opens its page when tapped, zooming out of itself. `group` keeps IDs apart when the
/// same place is in two rows of one screen.
struct PlaceLink<Label: View>: View {
    let place: Place
    let group: String
    @ViewBuilder var label: () -> Label
    @Environment(AppModel.self) private var app

    var body: some View {
        let id = "\(group)/\(place.id)"
        Button { app.router.open(place, source: id) } label: { label().zoomSource(id) }
            .buttonStyle(.pressable)
            .contextMenu { PlaceMenu(place: place) }
            .accessibilityHint("Opens the guide")
    }
}

/// The same choices wherever a place is long-pressed.
struct PlaceMenu: View {
    let place: Place
    @Environment(AppModel.self) private var app

    var body: some View {
        let isPlaying = app.player.isPlaying(place)
        let isFavorite = app.saved.isFavorite(place.id)
        Button(isPlaying ? "Pause" : "Listen", systemImage: isPlaying ? "pause" : "headphones") { app.listen(to: place) }
        Button(isFavorite ? "Remove from Favorites" : "Add to Favorites", systemImage: isFavorite ? "heart.slash" : "heart") {
            app.toggleFavorite(place)
        }
        Button("Add to list", systemImage: "text.badge.plus") { app.router.sheet = .saveTo(place) }
        if place.isLocated {
            Button("Directions", systemImage: "arrow.triangle.turn.up.right.diamond") { app.router.sheet = .directions(place) }
            Button("Show on map", systemImage: "map") {
                Journey.log(.placeMapTapped)
                app.router.showMap()
                app.map.focus(on: place)
            }
        }
        ShareLink(item: place.mapsLink, subject: Text(place.name))
    }
}

/// The person's picture in the corner. Opens Settings.
struct ProfileButton: View {
    /// Over the map it brings its own glass. In a toolbar the system adds it.
    var floats = false
    @Environment(AppModel.self) private var app

    var body: some View {
        let label = Label("Settings and account", systemImage: app.account.isSignedIn ? "person.crop.circle.fill" : "person.crop.circle")
        Group {
            if floats {
                Button { app.router.sheet = .settings } label: {
                    label.labelStyle(.iconOnly).font(.title2).frame(width: 44, height: 44).contentShape(.circle)
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: .circle)
                .accessibilityShowsLargeContentViewer()
            } else {
                // In a toolbar the whole circle only takes taps when the label is a Label.
                Button { app.router.sheet = .settings } label: { label }
            }
        }
        .accessibilityIdentifier("profile")
    }
}

/// The round X that closes a sheet.
struct CloseButton: ToolbarContent {
    @Environment(\.dismiss) private var dismiss

    var body: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button(role: .close) { dismiss() }
        }
    }
}

/// The checkmark that finishes a sheet where every change is saved as it's made.
struct DoneButton: ToolbarContent {
    @Environment(\.dismiss) private var dismiss

    var body: some ToolbarContent {
        ToolbarItem(placement: .confirmationAction) {
            Button(role: .confirm) { dismiss() }.tint(.brandFill)   // the checkmark is white in dark mode too
        }
    }
}
