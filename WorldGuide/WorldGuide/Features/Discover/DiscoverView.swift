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

    /// Not even Google has anything for any row, which happens far from any town.
    private var hasNothing: Bool {
        !app.settings.interests.isEmpty && app.settings.interests.allSatisfy {
            app.discover.rows[$0] == .loaded([]) && app.discover.searches[$0] == .done
        }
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
            GoogleCredit(alsoWikipedia: true)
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

/// One interest's best places. It asks for the well-known ones itself once it comes into view.
private struct InterestRow: View {
    let interest: Interest
    @State private var isInView = false
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .headline) private var cardWidth = PlaceCard.width

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            // With its arrow from the start. In very large text that can need a second line.
            SectionTitle(title: interest.rowTitle) { app.router.push(.interest(interest)) }
                .padding(.horizontal, Space.gutter)
            switch app.discover.rows[interest] ?? .loading {
            case .loading:
                // Only there in view, because its shimmer never stands still.
                PlaceCard.space(typeSize).overlay(alignment: .topLeading) { if isInView { skeleton } }
            case .failed(let problem):
                // As high as that, or a row at the edge of the screen would go in and out of view with every
                // answer, and ask on and on. With very large text that's a lot of space, so there it's at the top.
                ZStack(alignment: typeSize.isAccessibilitySize ? .topLeading : .center) {
                    PlaceCard.space(typeSize)
                    failed(problem.message)
                }
            case .loaded(let places):
                PlaceCarousel(places: places, group: interest.rawValue) {
                    if places.isEmpty || app.discover.searches[interest] != .done { MoreCard(interest: interest, isFirst: places.isEmpty) }
                }
                .id(app.discover.arrival)   // another city's row starts at its first place
            }
        }
        .padding(.bottom, Space.xxl)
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

/// The last card in a row: a tap asks Google for more places. That takes tokens, so the app never does it by itself.
private struct MoreCard: View {
    let interest: Interest
    /// No place of this kind is well known here.
    let isFirst: Bool
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .headline) private var width = PlaceCard.width

    var body: some View {
        PlaceCard.space(typeSize)
            .frame(width: min(width, 320))
            .overlay { content.padding(Space.l) }
            .background(Color.surface, in: .rect(cornerRadius: Radius.card, style: .continuous))
            .animation(.appMedium, value: app.discover.searches[interest])
    }

    @ViewBuilder private var content: some View {
        switch app.discover.searches[interest] {
        case nil:
            Button(action: search) {
                VStack(spacing: Space.m) {
                    IconTile(symbol: "magnifyingglass", tint: interest.tint, size: 44)
                    VStack(spacing: 2) {
                        Text(isFirst ? "Find places" : "Find more").font(.headline)
                        Text("Asks Google Maps").font(.subheadline).foregroundStyle(.secondary)
                    }
                }
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .contentShape(.rect)
            }
            .buttonStyle(.pressable)
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(isFirst ? "Find places" : "Find more"): \(interest.label)")
            .accessibilityHint("Asks Google Maps")
            .accessibilityIdentifier("findMore-\(interest.rawValue)")
        case .running:
            VStack(spacing: Space.m) {
                ProgressView()
                Text("Looking for places").font(.subheadline).foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
        case .failed(let problem):
            VStack(spacing: Space.m) {
                Text(problem.title(or: problem.message)).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
                SearchAgainButton(problem: problem, retry: search)
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .font(.subheadline.weight(.semibold))
            }
        case .done:
            Label("Nothing found nearby", systemImage: interest.symbol).font(.subheadline).foregroundStyle(.secondary)
        }
    }

    private func search() {
        Journey.log(.discoverMoreTapped, interest)
        app.discover.search(interest)
    }
}

/// Places side by side, one swipe apart, and something behind them. `group` keeps zoom IDs unique on a screen.
struct PlaceCarousel<Ending: View>: View {
    let places: [Place]
    let group: String
    @ViewBuilder let ending: () -> Ending
    @Environment(AppModel.self) private var app

    var body: some View {
        ScrollView(.horizontal) {
            LazyHStack(alignment: .top, spacing: Space.m) {
                ForEach(places) { place in
                    PlaceLink(place: place, group: group) { PlaceCard(place: place) }
                }
                ending()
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
    /// One more with each pull, and with each tap on "Try again" where the well-known places didn't come. What that starts
    /// then ends when someone leaves the page.
    @State private var tries = 0
    /// The visit on which someone last tapped for this kind of place. Opening this page was the first time.
    @State private var tappedVisit: Int?
    @Environment(AppModel.self) private var app

    /// On a ride, the page shows what's well known at each new spot, and Google waits for a tap.
    private var hasMovedOn: Bool { tappedVisit.map { app.discover.hasMovedOn(since: $0) } ?? false }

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
        // Whoever opens this has tapped for this kind of place, so where few are well known, Google is asked too. If nobody
        // knows yet where they are, that's for the first spot.
        .task(id: [app.discover.visit, app.discover.refills, tries]) {
            if tappedVisit == nil, app.discover.center != nil { tappedVisit = app.discover.visit }
            await app.discover.loadEnough([interest], asksGoogle: !hasMovedOn)
            await app.discover.loadRest(interest)
        }
        .refreshable {   // if something is still missing
            Journey.log(.discoverRefreshed)
            tryAgain()
            await app.discover.loadAll([interest])
        }
        .accessibilityIdentifier("interestPage")
    }

    @ViewBuilder private func content(_ state: SuggestionsModel.RowState) -> some View {
        switch state {
        case .loading,
             .failed where app.discover.searches[interest] == .running:
            SkeletonText(lines: 6).listRowBackground(Color.clear)
        case .failed(let problem):
            failed(problem, retry: tryAgain)
        case .loaded(let places):
            if !places.isEmpty {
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
                    if app.discover.searches[interest] == .done || app.discover.hasGoogle(interest) { GoogleCredit(alsoWikipedia: true) }
                }
            }
            ending(isFirst: places.isEmpty)
        }
    }

    /// Behind the well-known places: Google's, once someone asks for them.
    @ViewBuilder private func ending(isFirst: Bool) -> some View {
        switch app.discover.searches[interest] {
        case nil where isFirst && hasMovedOn:
            ContentUnavailableView {
                Label("Nothing well known nearby", systemImage: interest.symbol)
            } description: {
                Text("Google Maps may know some places.")
            } actions: {
                Button("Find places", systemImage: "magnifyingglass", action: search)
                    .mainButton()
                    .buttonBorderShape(.capsule)
            }
            .listRowBackground(Color.clear)
        case nil where isFirst, .running? where isFirst:
            SkeletonText(lines: 6).listRowBackground(Color.clear)
        case .failed(let problem) where isFirst:
            failed(problem) { app.discover.search(interest) }
        case .done where isFirst:
            ContentUnavailableView("Nothing well known nearby", systemImage: interest.symbol,
                                   description: Text("Try another city or another kind of place."))
                .listRowBackground(Color.clear)
        case .done:
            EmptyView()
        case nil, .running, .failed:
            Section {
                switch app.discover.searches[interest] {
                case .running:
                    HStack(spacing: Space.m) {
                        ProgressView()
                        Text("Looking for places").foregroundStyle(.secondary)
                    }
                    .accessibilityElement(children: .combine)
                case .failed(let problem):
                    VStack(alignment: .leading, spacing: 2) {
                        Text(problem.title(or: "Couldn’t load more")).font(.headline)
                        Text(problem.message).font(.subheadline).foregroundStyle(.secondary)
                    }
                    SearchAgainButton(problem: problem, retry: search)
                default:
                    Button("Find more", systemImage: "magnifyingglass", action: search)
                }
            } footer: {
                Text(app.discover.hasGoogle(interest) ? "Asks Google Maps." : "Asks Google Maps. The places above are from Wikipedia.")
            }
        }
    }

    private func search() {
        Journey.log(.discoverMoreTapped, interest)
        tappedVisit = app.discover.visit
        app.discover.search(interest)
    }

    private func tryAgain() {
        app.discover.retry([interest])
        tappedVisit = app.discover.visit
        tries += 1
    }

    private func failed(_ problem: PlacesProblem, retry: @escaping () -> Void) -> some View {
        ContentUnavailableView {
            Label(problem.title(or: "Couldn’t load these"), systemImage: "exclamationmark.triangle")
        } description: {
            Text(problem.message)
        } actions: {
            SearchAgainButton(problem: problem) {
                Journey.log(.discoverRetried)
                retry()
            }
            .mainButton()
            .buttonBorderShape(.capsule)
        }
        .listRowBackground(Color.clear)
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
