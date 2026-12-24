import MapKit
import SwiftUI

/// The first tab: the map edge to edge, with controls floating over it.
struct MapScreen: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        MapCanvas()
            .safeAreaInset(edge: .top, spacing: 0) { MapTopBar() }
            .safeAreaInset(edge: .bottom, spacing: 0) { MapBottomArea() }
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
    @State private var camera: MapCameraPosition = .userLocation(fallback: .automatic)

    var body: some View {
        @Bindable var map = app.map
        Map(position: $camera, selection: $map.selectedID) {
            UserAnnotation()
            PlacePins(places: map.route.map { [$0.place] } ?? map.places,
                      savedIDs: app.saved.placeIDs, heat: app.heat.levels)
            if let route = map.route {
                MapPolyline(route.option.polyline)
                    .stroke(Color.brand, style: StrokeStyle(lineWidth: 6, lineCap: .round, lineJoin: .round))
            }
        }
        .mapStyle(map.showsSatellite
                  ? .hybrid(elevation: .realistic, pointsOfInterest: .excludingAll)
                  : .standard(elevation: .realistic, pointsOfInterest: .excludingAll))
        .mapControls { MapCompass() }
        .onMapCameraChange(frequency: .onEnd) { app.map.cameraSettled(on: $0.region) }
        .onChange(of: map.cameraRequest, initial: true) { _, request in
            guard let request else { return }
            withAnimation(.appSlow) { camera = .region(request.region) }
            app.map.cameraRequest = nil
        }
        .onChange(of: map.selectedID) { _, _ in
            // Selecting a pin starts its guide, so it's there by the time the card is tapped.
            if let place = app.map.selectedPlace { app.guides.load(place) }
        }
        .sensoryFeedback(.selection, trigger: map.selectedID)
        .accessibilityIdentifier("map")
    }
}

private struct PlacePins: MapContent {
    let places: [Place]
    let savedIDs: Set<String>
    let heat: [String: HeatLevel]

    var body: some MapContent {
        ForEach(places) { place in
            Marker(place.name, systemImage: symbol(for: place), coordinate: place.coordinate)
                .tint(tint(for: place))
                .tag(place.id)
        }
    }

    private func symbol(for place: Place) -> String {
        if savedIDs.contains(place.id) { return "heart.fill" }
        if let level = heat[place.id], level >= .hot { return "flame.fill" }
        return place.category.symbol
    }

    private func tint(for place: Place) -> Color {
        if savedIDs.contains(place.id) { return .pink }
        if let level = heat[place.id], level >= .hot { return level.tint }
        return place.category.tint
    }
}

// MARK: - Top: city, profile, filters

private struct MapTopBar: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            HStack(spacing: Space.s) {
                Button { app.router.sheet = .cityPicker } label: {
                    HStack(spacing: 6) {
                        Text(app.discover.cityName ?? "World Guide")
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
                .accessibilityLabel("City: \(app.discover.cityName ?? "not known yet")")
                .accessibilityHint("Pick another city")
                .accessibilityIdentifier("cityButton")

                Spacer(minLength: 0)
                NearbyModeButton()
                ProfileButton()
                    .font(.title2)
                    .frame(width: 44, height: 44)
                    .contentShape(.circle)
                    .buttonStyle(.plain)
                    .glassEffect(.regular.interactive(), in: .circle)
            }
            .padding(.horizontal, Space.l)

            FilterRow()
        }
        .padding(.top, Space.xs)
        .padding(.bottom, Space.s)
    }
}

private struct FilterRow: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if let list = app.map.shownList {
            FilterChip(title: list.name, symbol: "xmark", isOn: true, onGlass: true) {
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
                            withAnimation(.appMedium) { app.showHotPlacesOnMap() }
                        }
                    }
                    ForEach(Interest.allCases.filter { $0 != .sightseeing }) { interest in
                        let isOn = app.map.filter == interest
                        FilterChip(title: interest.label, symbol: interest.symbol, isOn: isOn,
                                   tint: interest.tint, onGlass: true) {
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

// MARK: - Bottom: controls and one card at a time

private struct MapBottomArea: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(alignment: .trailing, spacing: Space.m) {
            MapControls()
            Group {
                if let route = app.map.route {
                    RouteCard(route: route)
                } else if let place = app.map.selectedPlace {
                    PlacePreviewCard(place: place)
                } else if app.here.isDenied, app.map.places.isEmpty {
                    LocationOffCard()
                } else if app.map.failedToLoad {
                    LoadFailedCard()
                }
            }
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
        .padding(.horizontal, Space.m)
        .padding(.bottom, Space.s)
        .animation(.appMedium, value: app.map.selectedID)
        .animation(.appMedium, value: app.map.route?.place)
        .animation(.appMedium, value: app.map.failedToLoad)
    }
}

private struct MapControls: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(spacing: 0) {
            Button { app.map.showsSatellite.toggle() } label: {
                Image(systemName: app.map.showsSatellite ? "map" : "globe.americas.fill")
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: 46, height: 46)
                    .contentShape(.rect)
            }
            .accessibilityLabel(app.map.showsSatellite ? "Show standard map" : "Show satellite map")
            Button(action: goToMe) {
                Image(systemName: "location.fill")
                    .frame(width: 46, height: 46)
                    .contentShape(.rect)
            }
            .accessibilityLabel("Show my location")
        }
        .font(.body.weight(.semibold))
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .capsule)
    }

    private func goToMe() {
        guard let coordinate = app.here.coordinate else { return app.here.requestPermission() }
        app.discover.returnHome(to: coordinate, city: app.here.city)
        app.map.move(to: coordinate, meters: 1_200)
    }
}

private struct LocationOffCard: View {
    @Environment(\.openURL) private var openURL
    @Environment(AppModel.self) private var app

    var body: some View {
        MapMessageCard(symbol: "location.slash.fill", title: "Location is off",
                       message: "Turn it on to see what's around you, or pick a city to explore.") {
            Button("Open Settings") {
                if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
            }
            .buttonStyle(.borderedProminent)
            Button("Pick a city") { app.router.sheet = .cityPicker }
                .buttonStyle(.bordered)
        }
    }
}

private struct LoadFailedCard: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        MapMessageCard(symbol: "wifi.exclamationmark", title: "Couldn't load places here",
                       message: "Check your connection and try again.") {
            Button("Try again") { app.map.reload() }.buttonStyle(.borderedProminent)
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
            HStack(spacing: Space.s) { actions() }
                .buttonBorderShape(.capsule)
                .font(.subheadline.weight(.semibold))
        }
        .padding(Space.l)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: Radius.sheet))
    }
}
