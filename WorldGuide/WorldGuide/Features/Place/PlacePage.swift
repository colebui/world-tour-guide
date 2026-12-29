import MapKit
import SwiftUI

/// A place's full page: photos, the main actions, the guide, and how to get there.
struct PlacePage: View {
    let place: Place
    @Environment(AppModel.self) private var app
    @Environment(\.verticalSizeClass) private var height
    @Environment(\.scenePhase) private var scenePhase
    @State private var titleInBar = false
    @State private var isOnScreen = false
    @State private var hasAutoPlayed = false
    @State private var isReadToEnd = false

    var body: some View {
        let guide = app.guides.guide(for: place)
        let heroHeight: CGFloat = height == .compact ? 220 : 400
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                PlaceHero(guide: guide, height: heroHeight)
                VStack(alignment: .leading, spacing: Space.xl) {
                    header
                    actions
                    PlaceHeatView(place: place)
                    PlaceEventsView(place: place)
                    GuideText(guide: guide)
                    if place.isLocated { GettingThere(place: place) }
                    credits(of: guide)
                }
                .padding(.horizontal, Space.gutter)
                .padding(.vertical, Space.l)
                .frame(maxWidth: 720, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
        }
        .ignoresSafeArea(.container, edges: .top)
        .scrollEdgeEffectStyle(titleInBar ? .hard : .soft, for: .top)   // solid like on every page, but not over the photo
        .background(Color(.systemBackground))
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y > heroHeight - 40 } action: { _, isPast in
            withAnimation(.appMedium) { titleInBar = isPast }
        }
        .navigationTitle(titleInBar ? place.name : "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
        .task(id: place.id) {
            open(guide)
            await remember()
        }
        .onAppear { isOnScreen = true }
        .onDisappear {
            isOnScreen = false
            Perf.cancel(for: place.id)
        }
        .onChange(of: guide.phase) { _, phase in
            if phase == .idle { app.guides.load(place) }   // subscribing or buying tokens unlocked it
            if app.player.guide?.id == place.id { hasAutoPlayed = true }   // started by hand, and maybe paused since
            autoPlay(guide)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, isOnScreen { app.heat.check(place) }   // tonight's karaoke may be over by now
        }
        .onChange(of: app.router.pendingAction?.placeID) { _, id in
            if isOnScreen, id == place.id { act() }   // a notification about the page that's already open
        }
        .accessibilityIdentifier("placePage")
    }

    /// Runs whenever the page comes on screen, also when someone returns to it.
    private func open(_ guide: Guide) {
        // Asking again without a free day left would bring the paywall up each time.
        if guide.phase != .failed(.freeDaysUsed) || !app.account.needsPlus { app.guides.load(place) }
        app.heat.check(place)
        act()
        autoPlay(guide)
    }

    /// Adds the place to "Recently viewed" once this page is open. That list is on a page behind this one and in
    /// two files, so updating it any sooner would only hold up the opening.
    private func remember() async {
        try? await Task.sleep(for: .seconds(1))
        if !Task.isCancelled { app.recents.add(place) }   // someone who's gone by now hardly looked at it
    }

    /// What the notification that opened this page asked for.
    private func act() {
        switch app.router.takeAction(for: place.id) {
        case .listen: if !app.player.isPlaying(place) { app.listen(to: place) }
        case .directions(let mode): app.router.sheet = .directions(place, preferred: mode)
        case nil: break
        }
    }

    /// "Play when a guide opens" in Settings: once for each page, and never over another guide.
    private func autoPlay(_ guide: Guide) {
        guard app.settings.autoPlay, !hasAutoPlayed, guide.phase == .ready else { return }
        hasAutoPlayed = true
        if app.player.status != .playing, app.player.status != .loading { app.listen(to: place, isAutomatic: true) }
    }

    // MARK: - Parts

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(place.name)
                .font(.largeTitle.bold())
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            PlaceMeta(place: place, showsVotes: true).font(.subheadline)
        }
    }

    private var actions: some View {
        VStack(spacing: Space.m) {
            ListenButton(place: place)
                .buttonBorderShape(.capsule)
                .controlSize(.extraLarge)
                .font(.headline)
            ActionTiles {
                if place.isLocated {
                    Button { app.router.sheet = .directions(place) } label: {
                        ActionTile(title: "Directions", symbol: "arrow.triangle.turn.up.right.diamond.fill")
                    }
                    .accessibilityIdentifier("directions")
                }
                Button { app.router.sheet = .saveTo(place) } label: {
                    ActionTile(title: "Add to list", symbol: "text.badge.plus")
                }
                ShareLink(item: place.mapsLink, subject: Text(place.name), message: Text("Found this on World Guide")) {
                    ActionTile(title: "Share", symbol: "square.and.arrow.up")
                }
                .onTap(log: .placeShared)
            }
        }
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) { FavoriteButton(place: place) }
        ToolbarSpacer(.fixed, placement: .topBarTrailing)
        ToolbarItem(placement: .topBarTrailing) {
            Menu("More", systemImage: "ellipsis") { PlaceMenu(place: place) }
        }
    }

    private func credits(of guide: Guide) -> some View {
        VStack(alignment: .leading, spacing: Space.s) {
            if guide.phase == .ready {
                Text("Written by AI from Wikipedia\(guide.text?.popCultureSources == nil ? "" : ", the web") and Google facts, so it can be wrong."
                     + (guide.photos.isEmpty ? "" : " Photos are from Wikimedia Commons."))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if place.rating != nil { GoogleCredit() }
        }
        .onScrollVisibilityChange { isVisible in   // the last thing on the page
            guard isVisible, guide.phase == .ready, !isReadToEnd else { return }
            isReadToEnd = true
            Journey.log(.placeReadToEnd)
        }
    }
}

// MARK: - Photos

/// Photos across the top, swiped sideways, growing when pulled down.
struct PlaceHero: View {
    let guide: Guide
    let height: CGFloat

    @State private var shownID: String?
    @State private var pull: CGFloat = 0

    private var shown: PlaceContent.Photo? { guide.photos.first { $0.id == shownID } ?? guide.photos.first }

    var body: some View {
        Color.clear
            .frame(height: height)
            .onGeometryChange(for: CGFloat.self) { max(0, $0.frame(in: .scrollView).minY) } action: { pull = $0 }
            .overlay(alignment: .bottom) {
                photos
                    .frame(height: height + pull)   // grows, because scaling it leaves a line where the mirrored edge begins
                    .backgroundExtensionEffect()    // under an iPad's sidebar, and to the edges of a phone on its side
                    .overlay(alignment: .bottom) {
                        ZStack {
                            if let shown { credit(shown, isShade: false).id(shown.id).transition(.opacity) }
                        }
                        .animation(.appMedium, value: shownID)
                        .allowsHitTesting(false)
                    }
            }
            .animation(.appMedium, value: guide.photos.count)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(guide.photos.isEmpty ? "View of \(guide.place.name)" : "\(guide.photos.count) photos of \(guide.place.name)")
    }

    private var photos: some View {
        // Apps built with the iOS 27 SDK can crash when the selection isn't one of the pages.
        TabView(selection: Binding { shown?.id } set: { id in
            if id != shown?.id { Journey.log(.placePhotoSwiped) }
            shownID = id
        }) {
            if guide.photos.isEmpty {
                PlaceImage(place: guide.place, isLarge: hasNoPhotos, height: height).tag(String?.none)
            } else {
                ForEach(guide.photos) { photo in
                    PlaceImage(place: guide.place, photoURL: URL(string: photo.url), onPhoto: { Perf.finish(.tapToPhotos, for: guide.id) })
                        .overlay(alignment: .bottom) { credit(photo, isShade: true) }
                        .tag(photo.id as String?)
                }
            }
        }
        .tabViewStyle(.page(indexDisplayMode: guide.photos.count > 1 ? .always : .never))
    }

    /// The guide is here, or failed, and there are no photos. Until then a big view of the spot isn't
    /// worth making, because photos usually follow within seconds.
    private var hasNoPhotos: Bool { (guide.phase == .ready && !guide.isArriving) || guide.phase.failure != nil }

    /// Who took it and under which license, which Wikimedia Commons asks for. The shade belongs to each photo,
    /// but the words lie over all of them, or the mirrored edges would show them too.
    @ViewBuilder private func credit(_ photo: PlaceContent.Photo, isShade: Bool) -> some View {
        let words = [photo.attribution, photo.license].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
        if !words.isEmpty {
            Text(words)
                .font(.caption2)
                .foregroundStyle(isShade ? .clear : .white)
                .lineLimit(2)
                .truncationMode(.middle)   // a long name may be cut, but not the license after it
                .padding(.horizontal, Space.gutter)
                .padding(.top, 40)
                .padding(.bottom, 32)   // above the page dots
                .frame(maxWidth: .infinity, alignment: .leading)
                .background { if isShade { LinearGradient(colors: [.clear, .black.opacity(0.7)], startPoint: .top, endPoint: .bottom) } }
        }
    }
}

// MARK: - Where it is

/// A view of the spot from Apple Maps, with Look Around when there's street imagery.
private struct GettingThere: View {
    let place: Place
    @Environment(AppModel.self) private var app
    @State private var scene: MKLookAroundScene?
    @State private var isLookingAround = false

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            SectionTitle(title: "Getting there")
            VStack(spacing: 0) {
                CardRow(title: "Show on map", symbol: "map.fill") {
                    Journey.log(.placeMapTapped)
                    app.router.showMap()
                    app.map.focus(on: place)
                }
                CardRowDivider()
                CardRow(title: "Directions", symbol: "arrow.triangle.turn.up.right.diamond.fill") { app.router.sheet = .directions(place) }
                if scene != nil {
                    CardRowDivider()
                    CardRow(title: "Look around", symbol: "binoculars.fill") {
                        Journey.log(.placeLookedAround)
                        isLookingAround = true
                    }
                }
            }
            .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Radius.card, style: .continuous))
            if let address = place.address {
                Text(address).font(.subheadline).foregroundStyle(.secondary).textSelection(.enabled)
            }
        }
        .task { scene = try? await MKLookAroundSceneRequest(coordinate: place.coordinate).scene }
        .lookAroundViewer(isPresented: $isLookingAround, initialScene: scene)
        .onChange(of: app.router.openings) { isLookingAround = false }
    }
}
