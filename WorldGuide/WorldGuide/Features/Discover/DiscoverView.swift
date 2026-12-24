import CoreLocation
import SwiftUI

/// What's good in the city you're in, or one you're planning to visit.
struct DiscoverView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    @State private var isPickingInterests = false

    var body: some View {
        let discover = app.discover
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Space.xxl) {
                PlannerCard().padding(.horizontal, Space.gutter)
                if discover.center != nil {
                    HotNowSection()
                    EventsSection()
                    ForEach(app.settings.interests) { InterestRow(interest: $0) }
                    Button("Choose what you see", systemImage: "slider.horizontal.3") { isPickingInterests = true }
                        .buttonStyle(.bordered)
                        .buttonBorderShape(.capsule)
                        .frame(maxWidth: .infinity)
                } else {
                    noCity
                }
            }
            .padding(.top, Space.s)
            .padding(.bottom, Space.xxl)
        }
        .background(Color.page)
        .navigationTitle(discover.cityName ?? "Discover")
        .navigationSubtitle(subtitle)
        .toolbar { toolbar }
        .refreshable { await refresh() }
        .task(id: LoadKey(center: discover.center, interests: app.settings.interests)) {
            app.heat.refresh()
            await discover.load(app.settings.interests)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { app.heat.refresh() }   // after a night, "tonight" is another day
        }
        .sheet(isPresented: $isPickingInterests) { InterestPicker() }
        .accessibilityIdentifier("discover")
    }

    private var subtitle: String {
        guard app.discover.cityName != nil else { return "" }
        return app.discover.isElsewhere ? "Exploring from afar" : "Around you"
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if app.discover.isElsewhere, let home = app.here.coordinate {
            ToolbarItem(placement: .topBarLeading) {
                Button("Back to where I am", systemImage: "location.fill") {
                    app.discover.returnHome(to: home, city: app.here.city)
                    app.map.move(to: home, meters: 1_200)
                }
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Button("Pick another city", systemImage: "building.2") { app.router.sheet = .cityPicker }
        }
        ToolbarSpacer(.fixed, placement: .topBarTrailing)
        ToolbarItem(placement: .topBarTrailing) { ProfileButton() }
    }

    private var noCity: some View {
        ContentUnavailableView {
            Label("Where to?", systemImage: "globe.americas.fill")
        } description: {
            Text(app.here.isDenied ? "Location is off. Pick a city to see what's good there."
                                   : "Finding where you are. You can also pick a city.")
        } actions: {
            Button("Pick a city") { app.router.sheet = .cityPicker }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
        }
    }

    private func refresh() async {
        await app.heat.reload()
        for interest in app.settings.interests where app.discover.rows[interest] == .failed {
            await app.discover.retry(interest)
        }
    }

    private struct LoadKey: Equatable {
        let latitude: Double?
        let longitude: Double?
        let interests: [Interest]

        init(center: CLLocationCoordinate2D?, interests: [Interest]) {
            latitude = center?.latitude
            longitude = center?.longitude
            self.interests = interests
        }
    }
}

// MARK: - Trip planner card

private struct PlannerCard: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        Button { app.openPlanner() } label: {
            HStack(spacing: Space.l) {
                Image(systemName: app.account.needsPlus ? "lock.fill" : "sparkles")
                    .font(.title2.weight(.semibold))
                    .frame(width: 48, height: 48)
                    .background(.white.opacity(0.18), in: .rect(cornerRadius: Radius.small, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(app.planner.messages.isEmpty ? "Plan my day" : "Continue your plan").font(.title3.bold())
                    Text("A route made of real places nearby")
                        .font(.subheadline)
                        .opacity(0.9)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.bold)).opacity(0.7)
            }
            .multilineTextAlignment(.leading)
            .foregroundStyle(.white)
            .padding(Space.l)
            .background(LinearGradient.brand, in: .rect(cornerRadius: Radius.card, style: .continuous))
        }
        .buttonStyle(.pressable)
        .accessibilityHint(app.account.needsPlus ? "Part of World Guide Plus" : "Opens the trip planner")
        .accessibilityIdentifier("plannerCard")
    }
}

// MARK: - A row of places

private struct InterestRow: View {
    let interest: Interest
    @Environment(AppModel.self) private var app

    var body: some View {
        let state = app.discover.rows[interest] ?? .loading
        if state != .loaded([]) {
            VStack(alignment: .leading, spacing: Space.m) {
                SectionTitle(title: interest.rowTitle, action: hasPlaces(state) ? { app.router.push(.interest(interest)) } : nil)
                    .padding(.horizontal, Space.gutter)
                switch state {
                case .loading: skeleton
                case .failed: failed
                case .loaded(let places): PlaceCarousel(places: places, group: interest.rawValue)
                }
            }
        }
    }

    private func hasPlaces(_ state: SuggestionsModel.RowState) -> Bool {
        if case .loaded(let places) = state { !places.isEmpty } else { false }
    }

    private var skeleton: some View {
        HStack(alignment: .top, spacing: Space.m) {
            ForEach(0..<3, id: \.self) { _ in
                VStack(alignment: .leading, spacing: Space.s) {
                    SkeletonBlock().frame(width: 236, height: 152)
                    SkeletonBlock(radius: 6).frame(width: 150, height: 15)
                    SkeletonBlock(radius: 6).frame(width: 100, height: 12)
                }
            }
        }
        .padding(.leading, Space.gutter)
        .frame(maxWidth: .infinity, alignment: .leading)
        .clipped()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading")
    }

    private var failed: some View {
        HStack {
            Text("Couldn't load these.").foregroundStyle(.secondary)
            Spacer()
            Button("Try again") { Task { await app.discover.retry(interest) } }
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
        }
        .font(.subheadline)
        .padding(.horizontal, Space.gutter)
    }
}

/// Places side by side, one swipe apart. `group` keeps zoom IDs unique on a screen.
struct PlaceCarousel: View {
    let places: [Place]
    let group: String

    var body: some View {
        ScrollView(.horizontal) {
            LazyHStack(alignment: .top, spacing: Space.m) {
                ForEach(places) { place in
                    PlaceLink(place: place, group: group) { PlaceCard(place: place) }
                }
            }
            .scrollTargetLayout()
        }
        .scrollIndicators(.hidden)
        .scrollTargetBehavior(.viewAligned)
        .contentMargins(.horizontal, Space.gutter, for: .scrollContent)
    }
}

// MARK: - One interest, in full

struct InterestPage: View {
    let interest: Interest
    @Environment(AppModel.self) private var app

    var body: some View {
        List {
            switch app.discover.rows[interest] ?? .loading {
            case .loading:
                SkeletonText(lines: 6).listRowBackground(Color.clear)
            case .failed:
                ContentUnavailableView {
                    Label("Couldn't load these", systemImage: "wifi.exclamationmark")
                } actions: {
                    Button("Try again") { Task { await app.discover.retry(interest) } }
                        .buttonStyle(.borderedProminent)
                        .buttonBorderShape(.capsule)
                }
                .listRowBackground(Color.clear)
            case .loaded(let places) where places.isEmpty:
                ContentUnavailableView("Nothing well known nearby", systemImage: interest.symbol,
                                       description: Text("Try another city or another kind of place."))
                    .listRowBackground(Color.clear)
            case .loaded(let places):
                ForEach(places) { place in
                    PlaceLink(place: place, group: "page-\(interest.rawValue)") { PlaceRow(place: place) }
                        .listRowInsets(.init(top: Space.s, leading: Space.l, bottom: Space.s, trailing: Space.l))
                        .swipeActions(edge: .leading) {
                            Button { app.toggleFavorite(place) } label: { Label("Favorite", systemImage: "heart.fill") }
                                .tint(.pink)
                        }
                }
            }
        }
        .navigationTitle(interest.rowTitle)
        .navigationSubtitle(app.discover.cityName ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Show on map", systemImage: "map") {
                    app.map.setFilter(interest)
                    if let center = app.discover.center { app.map.move(to: center, meters: 3_000) }
                    app.router.showMap()
                }
            }
        }
        .task { await app.discover.load([interest]) }
    }
}

// MARK: - Interests

/// Chips for what someone is into. Used by setup, Settings and Discover.
struct InterestChips: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        WrappingLayout {
            ForEach(Interest.allCases) { interest in
                FilterChip(title: interest.label, symbol: interest.symbol,
                           isOn: app.settings.interests.contains(interest), tint: interest.tint) {
                    withAnimation(.appPop) { app.settings.toggle(interest) }
                }
            }
        }
        .sensoryFeedback(.selection, trigger: app.settings.interests)
    }
}

struct InterestPicker: View {
    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Space.l) {
                    Text("Discover shows a row for each, and the trip planner keeps them in mind.")
                        .foregroundStyle(.secondary)
                    InterestChips()
                }
                .padding(Space.gutter)
            }
            .navigationTitle("What are you into?")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { DoneButton() }
        }
        .presentationDetents([.medium, .large])
    }
}
