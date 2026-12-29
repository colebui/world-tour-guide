import SwiftUI

/// What's good in the city you're in, or one you're planning to visit.
struct DiscoverView: View {
    @Environment(AppModel.self) private var app
    @State private var isPickingInterests = false
    @State private var position = ScrollPosition()

    var body: some View {
        ScrollView {
            // Each part brings its own space below, so one with nothing to show takes no room at all. Not a lazy
            // stack: in very large text iOS lost its place in it, and the page jumped or froze for good.
            VStack(alignment: .leading, spacing: 0) {
                PlannerCard()
                    .padding(.horizontal, Space.gutter)
                    .padding(.bottom, Space.xxl)
                if app.discover.center == nil {
                    NoCityView()
                } else {
                    HotNowSection().padding(.bottom, Space.xxl)
                    EventsSection().padding(.bottom, Space.xxl)
                    ForEach(app.settings.interests) { InterestRow(interest: $0) }
                    if hasNothing { NothingNearby() }
                    ending
                }
            }
            .padding(.top, Space.s)
        }
        .scrollPosition($position)
        // Another city starts at the top. Moving around while reading doesn't.
        .onChange(of: app.discover.arrival) { position.scrollTo(edge: .top) }
        .background(Color.page)
        .navigationTitle(app.discover.cityName ?? "Discover")
        .navigationSubtitle(subtitle)   // under the big title
        .subtitle(subtitle)             // under the small one, once the page is scrolled
        .toolbar { toolbar }
        .refreshable { await refresh() }
        .task { app.heat.refresh() }
        .sheet(isPresented: $isPickingInterests) { InterestPicker().onOpen(log: .interestsOpened) }
        .onChange(of: app.router.openings) { isPickingInterests = false }
        .accessibilityIdentifier("discover")
    }

    private var subtitle: String {
        guard app.discover.cityName != nil else { return "" }
        return app.discover.isElsewhere ? "Planning a visit" : "Around you"
    }

    /// Every row came back empty, which happens far from any town.
    private var hasNothing: Bool {
        !app.settings.interests.isEmpty && app.settings.interests.allSatisfy { app.discover.rows[$0] == .loaded([]) }
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if app.discover.isElsewhere, app.here.coordinate != nil {
            ToolbarItem(placement: .topBarLeading) {
                Button("Back to my location", systemImage: "location.fill") {
                    Journey.log(.discoverHomeTapped)
                    app.returnHome()
                }
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Button("Pick another city", systemImage: "building.2") { app.router.sheet = .cityPicker }
        }
        ToolbarSpacer(.fixed, placement: .topBarTrailing)
        ToolbarItem(placement: .topBarTrailing) { ProfileButton() }
    }

    private var ending: some View {
        VStack(spacing: Space.l) {
            Button("Choose what you see", systemImage: "slider.horizontal.3") { isPickingInterests = true }
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
            GoogleCredit()
        }
        .frame(maxWidth: .infinity)
        .padding(.bottom, Space.xl)
    }

    /// Asks again for what's hot and for rows that didn't come. The other rows are kept: which places are
    /// popular doesn't change within a day.
    private func refresh() async {
        Journey.log(.discoverRefreshed)
        app.discover.retry(app.settings.interests)
        await app.heat.reload()
    }
}

// MARK: - Nothing to show

/// Stands in for places while there's no city to show them for.
struct NoCityView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        ContentUnavailableView {
            Label("Where to?", systemImage: "globe.americas.fill")
        } description: {
            Text(app.here.isAllowed ? "Finding where you are. You can also pick a city."
                                    : "Location is off. Pick a city to see what’s good there.")
        } actions: {
            Button("Pick a city") { app.router.sheet = .cityPicker }
                .mainButton()
                .buttonBorderShape(.capsule)
        }
    }
}

private struct NothingNearby: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        ContentUnavailableView {
            Label("Nothing well known nearby", systemImage: "binoculars")
        } description: {
            Text("Try a town close by, or choose other kinds of places.")
        } actions: {
            Button("Pick another city") { app.router.sheet = .cityPicker }
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
        }
    }
}

// MARK: - Trip planner card

private struct PlannerCard: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // Like PlaceRow: very large words need the whole width.
        let isLarge = typeSize.isAccessibilitySize
        let layout = isLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.m)) : AnyLayout(HStackLayout(spacing: Space.l))
        Button { app.openPlanner() } label: {
            layout {
                Image(systemName: app.account.needsPlus ? "lock.fill" : "sparkles")
                    .font(.system(size: 22, weight: .semibold))
                    .frame(width: 48, height: 48)
                    .background(.white.opacity(0.18), in: .rect(cornerRadius: Radius.small, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(app.planner.messages.isEmpty ? "Plan my day" : "Continue your plan").font(.title3.bold())
                    Text("Get a route through real places").font(.subheadline)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if !isLarge { Image(systemName: "chevron.right").font(.footnote.weight(.bold)).opacity(0.7) }
            }
            .multilineTextAlignment(.leading)
            .foregroundStyle(.white)
            .padding(Space.l)
            .background(LinearGradient.brandFill, in: .rect(cornerRadius: Radius.card, style: .continuous))
        }
        .buttonStyle(.pressable)
        .accessibilityHint(app.account.needsPlus ? "Part of World Guide Plus" : "Opens the trip planner")
        .accessibilityIdentifier("plannerCard")
    }
}

// MARK: - A row of places

/// One interest's best places. It asks for them itself once it comes into view, so a row nobody
/// scrolls to costs nothing.
private struct InterestRow: View {
    let interest: Interest
    @State private var isInView = false
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .headline) private var cardWidth = PlaceCard.width

    var body: some View {
        let state = app.discover.rows[interest] ?? .loading
        let isEmpty = state == .loaded([])
        VStack(alignment: .leading, spacing: Space.m) {
            if isEmpty {
                Color.clear.frame(height: 1)   // nothing to see, but still there to ask again after a short ride
            } else {
                // With its arrow from the start. In very large text that can need a second line.
                SectionTitle(title: interest.rowTitle) { app.router.push(.interest(interest)) }
                    .padding(.horizontal, Space.gutter)
                switch state {
                case .loading:
                    // Only there in view, because its shimmer never stands still.
                    PlaceCard.space(typeSize).overlay(alignment: .topLeading) { if isInView { skeleton } }
                case .failed(let problem):
                    // As high as that, or a row at the edge of the screen would go in and out of view with every
                    // answer, and ask on and on. With very large text that's a lot of space, so there it's at the top.
                    ZStack(alignment: typeSize.isAccessibilitySize ? .topLeading : .center) {
                        PlaceCard.space(typeSize)
                        failed(problem)
                    }
                case .loaded(let places):
                    PlaceCarousel(places: places, group: interest.rawValue)
                        .id(app.discover.arrival)   // another city's row starts at its first place
                }
            }
        }
        .padding(.bottom, isEmpty ? 0 : Space.xxl)
        .onScrollVisibilityChange(threshold: 0.01) { isInView = $0 }
        .task(id: isInView ? app.discover.visit : nil) {
            // Another city starts at the top. For a moment the rows further down are still in view, and they
            // shouldn't ask. So each one looks again after the wait, because iOS can be late to cancel this.
            try? await Task.sleep(for: .milliseconds(50))
            guard isInView, !Task.isCancelled else { return }
            app.discover.load(interest)
        }
    }

    private var skeleton: some View {
        HStack(alignment: .top, spacing: Space.m) {
            ForEach(0..<3, id: \.self) { _ in
                VStack(alignment: .leading, spacing: Space.s) {
                    SkeletonBlock().frame(width: min(cardWidth, 320), height: 152)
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

    private func failed(_ problem: String) -> some View {
        ButtonRow {
            Text(problem).foregroundStyle(.secondary)
            Button("Try again") {
                Journey.log(.discoverRetried)
                app.discover.retry([interest])
            }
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
    @Environment(AppModel.self) private var app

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
        // The whole row at once, so the cards that aren't in view yet are ready too.
        .onChange(of: places, initial: true) { _, places in app.guides.prefetch(places) }
    }
}

// MARK: - One interest, in full

struct InterestPage: View {
    let interest: Interest
    @Environment(AppModel.self) private var app

    private var places: [Place] {
        if case .loaded(let places)? = app.discover.rows[interest] { places } else { [] }
    }

    var body: some View {
        List {
            if app.discover.center == nil {
                NoCityView().listRowBackground(Color.clear)
            } else {
                content(app.discover.rows[interest] ?? .loading)
            }
        }
        .navigationTitle(interest.rowTitle)
        .subtitle(app.discover.cityName ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Show on map", systemImage: "map") {
                    Journey.log(.discoverMapTapped)
                    app.map.show(places, named: interest.rowTitle)
                    app.router.showMap()
                }
                .disabled(places.isEmpty)
            }
        }
        .task(id: app.discover.visit) { app.discover.load(interest) }
        .refreshable {   // if the new places didn't come after a short ride
            Journey.log(.discoverRefreshed)
            await app.discover.loadAll([interest])
        }
        .accessibilityIdentifier("interestPage")
    }

    @ViewBuilder private func content(_ state: SuggestionsModel.RowState) -> some View {
        switch state {
        case .loading:
            SkeletonText(lines: 6).listRowBackground(Color.clear)
        case .failed(let problem):
            ContentUnavailableView {
                Label("Couldn’t load these", systemImage: "exclamationmark.triangle")
            } description: {
                Text(problem)
            } actions: {
                Button("Try again") {
                    Journey.log(.discoverRetried)
                    app.discover.retry([interest])
                }
                    .mainButton()
                    .buttonBorderShape(.capsule)
            }
            .listRowBackground(Color.clear)
        case .loaded(let places) where places.isEmpty:
            ContentUnavailableView("Nothing well known nearby", systemImage: interest.symbol,
                                   description: Text("Try another city or another kind of place."))
                .listRowBackground(Color.clear)
        case .loaded(let places):
            Section {
                ForEach(places) { place in
                    PlaceLink(place: place, group: "page-\(interest.rawValue)") { PlaceRow(place: place) }
                        .listRowInsets(.init(top: Space.s, leading: Space.l, bottom: Space.s, trailing: Space.l))
                        .swipeActions(edge: .leading) {
                            Button { app.toggleFavorite(place) } label: { Label("Favorite", systemImage: "heart.fill") }
                                .tint(.pink)
                        }
                }
            } footer: {
                GoogleCredit()
            }
        }
    }
}

// MARK: - Interests

/// Chips for what someone is into. Used by setup, Settings and Discover.
struct InterestChips: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // Up to a certain size a chip brings some space above and below, for the finger.
        WrappingLayout(lineSpacing: typeSize.isAccessibilitySize ? Space.s : Space.xs) {
            ForEach(Interest.allCases) { interest in
                FilterChip(title: interest.label, symbol: interest.symbol,
                           isOn: app.settings.interests.contains(interest), fill: interest.fill) {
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
        .halfSheet()
    }
}
