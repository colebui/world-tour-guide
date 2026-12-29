import MapKit
import SwiftUI

/// The first tab: the map edge to edge, with controls floating over it.
struct MapScreen: View {
    @Environment(AppModel.self) private var app
    @Environment(\.verticalSizeClass) private var height

    var body: some View {
        MapCanvas()
            // On a phone on its side the card stands at the right and takes its room from there. Taken from the bottom,
            // it would leave only a narrow strip of the map. This one comes first, so the top bar keeps the full width.
            .safeAreaInset(edge: .trailing, alignment: .bottom, spacing: 0) { if height == .compact { MapBottomArea() } }
            .safeAreaInset(edge: .top, spacing: 0) { MapTopBar() }
            .safeAreaInset(edge: .bottom, spacing: 0) { if height != .compact { MapBottomArea() } }
            .ignoresSafeArea(.keyboard, edges: .bottom)   // the only keyboard here belongs to a sheet above the map
            .toolbar(.hidden, for: .navigationBar)
            .task {
                // First-run setup asks for location itself, after explaining why.
                if app.settings.hasFinishedSetup, app.here.authorization == .notDetermined { app.here.requestPermission() }
            }
    }
}

// MARK: - The map itself

/// Kept apart from the controls so typing, sheets and playback never redraw the map.
private struct MapCanvas: View {
    @Environment(AppModel.self) private var app
    @Environment(\.verticalSizeClass) private var height
    @State private var camera: MapCameraPosition = .userLocation(fallback: .automatic)
    @State private var size = CGSize.zero

    var body: some View {
        @Bindable var map = app.map
        Map(position: $camera, selection: $map.selectedID.onPick { Journey.log($0 == nil ? .mapCardClosed : .mapPinTapped) }) {
            UserAnnotation()
            PlacePins(places: map.route.map { [$0.place] } ?? map.places,
                      favoriteIDs: Set(app.saved.favorites.map(\.id)), savedIDs: app.saved.placeIDs, heat: app.heat.levels)
                .annotationTitles(map.route == nil ? .automatic : .hidden)   // the route's card has the name
            if let route = map.route {
                // The white edge keeps it apart from the roads, on a light, dark or satellite map.
                MapPolyline(route.option.polyline).stroke(.white, style: .route(width: 10))
                MapPolyline(route.option.polyline).stroke(Color.brandFill, style: .route(width: 6))
            }
        }
        .mapStyle(map.showsSatellite
                  ? .hybrid(elevation: .realistic, pointsOfInterest: .excludingAll)
                  : .standard(elevation: .realistic, pointsOfInterest: .excludingAll))
        .mapControls { MapCompass() }
        .onAppear {
            // Without a location the first pins wait for something else than us.
            if !app.here.isAllowed { Perf.cancel(.launchToPins) }
        }
        .onDisappear { Perf.cancel(.launchToPins) }   // they went on to a place or another tab before there were any
        .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0; begin() }
        .task {
            // Out of a pocket, a phone takes a moment to know where it is.
            for await isKnown in Observations({ app.here.coordinate != nil }) where isKnown { break }
            begin()
        }
        .onMapCameraChange(frequency: .onEnd) { change in
            if camera.positionedByUser, app.map.isMoved(to: change.region) { Journey.logOnce(.mapMoved) }
            app.map.cameraSettled(on: change.region)
        }
        .onChange(of: map.places, initial: true) { _, places in app.guides.prefetch(app.map.nearestFirst(places)) }
        .onChange(of: map.cameraRequest, initial: true) { _, request in
            guard let request else { return }
            var region = request.region
            // The map ignores the position it was given last, even if the phone was turned since and it shows something else.
            if camera == .region(region) { region.span.latitudeDelta *= 1.001 }
            withAnimation(.appSlow) { camera = .region(region) }
            app.map.cameraRequest = nil
        }
        .onChange(of: height) {
            Task {
                try? await Task.sleep(for: .milliseconds(400))   // until the map has turned too
                app.map.showChosenAgain()
            }
        }
        .tint(.blue)   // for the dot that shows where you are, which is blue on every map
        .sensoryFeedback(.selection, trigger: map.selectedID)
        .accessibilityIdentifier("map")
    }

    /// Gets the first pins before the map has come to rest, unless someone has moved it elsewhere.
    private func begin() {
        guard camera.followsUserLocation, let start = app.map.begin(at: app.here.coordinate, size: size) else { return }
        camera = .userLocation(fallback: .region(start))
    }
}

private extension StrokeStyle {
    static func route(width: CGFloat) -> StrokeStyle { StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round) }
}

private struct PlacePins: MapContent {
    let places: [Place]
    let favoriteIDs: Set<String>
    let savedIDs: Set<String>
    let heat: [String: HeatLevel]

    var body: some MapContent {
        ForEach(places) { place in
            let look = self.look(of: place)
            Marker(place.name, systemImage: look.symbol, coordinate: place.coordinate)
                .tint(look.tint)
                .tag(place.id)
        }
    }

    private func look(of place: Place) -> (symbol: String, tint: Color) {
        if favoriteIDs.contains(place.id) { return ("heart.fill", .pink) }
        if savedIDs.contains(place.id) { return ("bookmark.fill", .brandFill) }
        if let level = heat[place.id], level >= .hot { return ("flame.fill", level.tint) }
        return (place.category.symbol, place.category.tint)
    }
}

// MARK: - Top: city, profile, filters

private struct MapTopBar: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s) {
            HStack(spacing: Space.s) {
                Button { app.router.sheet = .cityPicker } label: {
                    HStack(spacing: 6) {
                        Text(city)
                            .font(.headline)
                            .lineLimit(1)
                            .contentTransition(.opacity)
                        Image(systemName: "chevron.down").font(.caption.weight(.bold)).foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 18)
                    .frame(minHeight: 44)
                    .contentShape(.capsule)
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: .capsule)
                .accessibilityLabel(app.discover.cityName.map { "City: \($0)" } ?? "Pick a city")
                .accessibilityHint("Pick another city")
                .accessibilityIdentifier("cityButton")

                Spacer(minLength: 0)
                NearbyModeButton()
                ProfileButton(floats: true)
            }
            .padding(.horizontal, Space.l)

            if app.map.route == nil {
                VStack(alignment: .leading, spacing: 0) {
                    FilterRow()
                    StatusLine()
                }
                .transition(.opacity)
            }
        }
        .floatingControls()
        .padding(.vertical, Space.xs)
        .background(alignment: .top) { TopFade() }   // or street names run through the clock
        .animation(.appMedium, value: app.map.route == nil)
    }

    private var city: String {
        app.discover.cityName ?? (app.here.isAllowed || app.discover.center != nil ? "Nearby" : "Pick a city")
    }
}

/// Blurs the street names that run under the clock. iOS does that itself for lists, but not for a map.
/// Goes at the top of the screen and takes up no room there.
private struct TopFade: View {
    var body: some View {
        Rectangle()
            .fill(.ultraThinMaterial)
            .mask {
                LinearGradient(stops: [.init(color: .black, location: 0.35), .init(color: .clear, location: 1)],
                               startPoint: .top, endPoint: .bottom)
            }
            .padding(.bottom, -Space.xxl)   // ends behind the buttons, so there's no edge to see
            .ignoresSafeArea(edges: [.top, .horizontal])
            .frame(height: 0)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

private struct FilterRow: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if let list = app.map.shownList {
            FilterChip(title: list.name, symbol: "xmark", isOn: true, onGlass: true) {
                Journey.log(.mapListClosed)
                withAnimation(.appMedium) { app.map.closeList() }
            }
            .padding(.horizontal, Space.l)
            .accessibilityHint("Stops showing this list")
        } else {
            filters
        }
    }

    private var filters: some View {
        ScrollView(.horizontal) {
            GlassEffectContainer(spacing: Space.s) {
                HStack(spacing: Space.s) {
                    if !app.heat.hot.isEmpty {
                        FilterChip(title: "Hot", symbol: "flame.fill", isOn: false, onGlass: true) {
                            Journey.log(.mapHotTapped)
                            withAnimation(.appMedium) { app.showHotPlacesOnMap() }
                        }
                    }
                    ForEach(Interest.allCases.filter { $0 != .sightseeing }) { interest in
                        let isOn = app.map.filter == interest
                        FilterChip(title: interest.label, symbol: interest.symbol, isOn: isOn,
                                   fill: interest.fill, onGlass: true) {
                            Journey.log(isOn ? .mapFilterOff : .mapFilterOn, interest)
                            withAnimation(.appMedium) { app.map.setFilter(isOn ? nil : interest) }
                        }
                    }
                }
            }
        }
        .scrollIndicators(.hidden)
        .contentMargins(.horizontal, Space.l, for: .scrollContent)
        .scrollClipDisabled()
    }
}

/// Under the chips: the button that asks Google for more, or why there are no pins. It lies on the map and takes no room
/// from it, or the map would move with it.
private struct StatusLine: View {
    @Environment(AppModel.self) private var app
    @State private var shown: MapModel.Status?

    var body: some View {
        ZStack(alignment: .top) {
            switch shown {
            case nil: EmptyView()
            case .canSearch:
                FilterChip(title: "Search this area", symbol: "magnifyingglass", isOn: false, onGlass: true) {
                    Journey.log(.mapAreaSearched)
                    withAnimation(.appMedium) { app.map.searchHere() }
                }
                .accessibilityHint("Asks Google Maps for more places")
                .accessibilityIdentifier("searchHere")
                .transition(.opacity)
            case .loading?, .searching?, .tooFarOut?, .nothingHere?:
                note.transition(.opacity)
            }
        }
        .padding(.horizontal, Space.l)
        .frame(maxWidth: .infinity)
        .frame(height: 0, alignment: .top)
        .task(id: current) {
            // What only says something waits a moment, so it doesn't flash by on every move.
            if let current, current != .canSearch, current != .searching {
                if shown == .canSearch { withAnimation(.appMedium) { shown = nil } }
                try? await Task.sleep(for: .milliseconds(600))
                guard !Task.isCancelled else { return }
                if current != .loading { AccessibilityNotification.Announcement(words(for: current)).post() }
            }
            withAnimation(.appMedium) { shown = current }
        }
    }

    private var note: some View {
        HStack(spacing: Space.s) {
            if shown == .loading || shown == .searching { ProgressView().controlSize(.small) }
            Text(shown.map(words) ?? "").font(.footnote.weight(.medium))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, Space.s)
        .glassEffect(.regular, in: .capsule)
        .padding(.top, Space.xs)
        .accessibilityElement(children: .combine)
    }

    private var current: MapModel.Status? {
        // No help while the phone looks for itself.
        app.map.status == .tooFarOut && app.discover.center == nil ? nil : app.map.status
    }

    private func words(for status: MapModel.Status) -> String {
        switch status {
        case .loading, .searching: "Looking for places"
        case .canSearch: "Search this area"
        case .tooFarOut: "Zoom in to see places."
        case .nothingHere: "Nothing here. Move the map or try another filter."
        }
    }
}

private extension View {
    /// Buttons over the map don't grow with very large text, because they'd cover the map. Holding
    /// one shows what it does in large letters instead, as iOS does for the tab bar.
    func floatingControls() -> some View { dynamicTypeSize(...DynamicTypeSize.xxxLarge) }
}

// MARK: - Bottom: controls and one card at a time

private struct MapBottomArea: View {
    @Environment(AppModel.self) private var app
    @Environment(\.verticalSizeClass) private var height
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AccessibilityFocusState private var isCardFocused: Bool

    var body: some View {
        // On a phone on its side there's no height to spare, so the card goes next to the buttons.
        let layout = height == .compact
            ? AnyLayout(HStackLayout(alignment: .bottom, spacing: Space.m))
            : AnyLayout(VStackLayout(alignment: .trailing, spacing: Space.m))
        layout {
            MapControls()
            card
                // Larger, and there's no map left. A phone on its side has room for even less.
                .dynamicTypeSize(...(height == .compact ? DynamicTypeSize.xxxLarge : .accessibility1))
                .frame(maxWidth: 420)
                .transition(.slideIn(from: .bottom, reduceMotion: reduceMotion))
                .accessibilityFocused($isCardFocused)
        }
        .frame(maxWidth: height == .compact ? nil : .infinity, alignment: .trailing)
        .padding(.horizontal, Space.m)
        .padding(.bottom, Space.s)
        // The buttons lie on the map and take no room from it. Otherwise Apple's name, which has to be there, would
        // float as high above the card as they are tall.
        .padding(.top, height == .compact ? 0 : -(MapControls.height + Space.m))
        .animation(.appMedium, value: app.map.selectedID)
        .animation(.appMedium, value: app.map.route?.place)
        .animation(.appMedium, value: app.map.problem)
        .onChange(of: app.map.selectedID) { _, id in
            guard id != nil else { return }
            Task {
                try? await Task.sleep(for: .milliseconds(400))   // until the card is there
                isCardFocused = true
            }
        }
    }

    @ViewBuilder private var card: some View {
        if let route = app.map.route {
            RouteCard(route: route)
        } else if let place = app.map.selectedPlace {
            PlacePreviewCard(place: place)
        } else if app.isLost {
            LocationOffCard()
        } else if let problem = app.map.problem {
            LoadFailedCard(problem: problem)
        }
    }
}

private struct MapControls: View {
    private static let side: CGFloat = 46
    static let height = side * 2
    @Environment(AppModel.self) private var app
    @Environment(\.openURL) private var openURL
    @State private var asksForLocation = false

    var body: some View {
        VStack(spacing: 0) {
            button(app.map.showsSatellite ? "Show standard map" : "Show satellite map",
                   app.map.showsSatellite ? "map" : "globe.americas.fill") {
                Journey.log(.mapLookChanged, app.map.showsSatellite ? .standard : .satellite)
                app.map.showsSatellite.toggle()
            }
            button("Show my location", "location.fill", action: goToMe)
        }
        .floatingControls()
        .font(.body.weight(.semibold))
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .capsule)
        .alert("Location is off", isPresented: $asksForLocation) {
            Button("Open Settings") {
                Journey.log(.mapSettingsOpened)
                openURL(.appSettings)
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Turn it on for World Guide to see where you are on the map.")
        }
    }

    private func button(_ title: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
                .labelStyle(.iconOnly)
                .contentTransition(.symbolEffect(.replace))
                .frame(width: Self.side, height: Self.side)
                .contentShape(.rect)
        }
        .accessibilityShowsLargeContentViewer()
    }

    private func goToMe() {
        Journey.log(.mapLocated)
        if app.here.coordinate != nil {
            app.returnHome()
        } else if app.here.isDenied {
            asksForLocation = true   // iOS only asks once, so this has to happen in Settings
        } else {
            app.here.requestPermission()
        }
    }
}

private struct LocationOffCard: View {
    @Environment(\.openURL) private var openURL
    @Environment(AppModel.self) private var app

    var body: some View {
        MapMessageCard(symbol: "location.slash.fill", title: "Location is off",
                       message: "Turn it on to see what’s around you, or pick a city to explore.") {
            Button("Open Settings") {
                Journey.log(.mapSettingsOpened)
                openURL(.appSettings)
            }
            .mainButton()
            Button("Pick a city") { app.router.sheet = .cityPicker }.buttonStyle(.bordered)
        }
    }
}

private struct LoadFailedCard: View {
    let problem: PlacesProblem
    @Environment(AppModel.self) private var app

    var body: some View {
        MapMessageCard(symbol: problem.isOutOfTokens ? "circle.hexagongrid.fill" : "exclamationmark.triangle.fill",
                       title: problem.title(or: "Couldn’t load places here"), message: problem.message) {
            SearchAgainButton(problem: problem) {
                Journey.log(.mapRetried)
                app.map.reload()
            }
            .mainButton()
        }
    }
}

private struct MapMessageCard<Actions: View>: View {
    let symbol: String
    let title: String
    let message: String
    @ViewBuilder var actions: () -> Actions

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            HStack(alignment: .top, spacing: Space.m) {
                Image(systemName: symbol).font(.title2).foregroundStyle(Color.brand)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.headline)
                    Text(message).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            ButtonRow(content: actions)
                .buttonBorderShape(.capsule)
                .controlSize(.large)
                .font(.subheadline.weight(.semibold))
        }
        .padding(Space.l)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: Radius.sheet))
    }
}
