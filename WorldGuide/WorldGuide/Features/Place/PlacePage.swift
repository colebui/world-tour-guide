import MapKit
import SwiftUI

/// A place's full page: photos, the main actions, the guide, and how to get there.
struct PlacePage: View {
    let place: Place
    @Environment(AppModel.self) private var app
    @Environment(\.verticalSizeClass) private var height
    @State private var titleInBar = false
    @State private var isOnScreen = false
    @State private var hasAutoPlayed = false

    var body: some View {
        let _ = Perf.mark("page body")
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
        .toolbarBackgroundVisibility(titleInBar ? .visible : .hidden, for: .navigationBar)   // the photo goes up to the edge
        .background(Color(.systemBackground))
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y > heroHeight - 40 } action: { _, isPast in
            withAnimation(.appMedium) { titleInBar = isPast }
        }
        .navigationTitle(titleInBar ? place.name : "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
        .task(id: place.id) { Perf.mark("page task"); open(guide); Perf.mark("page task done") }
        .onAppear { isOnScreen = true; Perf.mark("page appears") }
        .onDisappear {
            isOnScreen = false
            Perf.cancel(for: place.id)
        }
        .onChange(of: guide.phase) { _, phase in
            if phase == .idle { app.guides.load(place) }   // subscribing unlocked it
            autoPlay(guide)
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
        app.recents.add(place)
        app.heat.check(place)
        act()
        autoPlay(guide)
    }

    /// What the notification that opened this page asked for.
    private func act() {
        switch app.router.takeAction(for: place.id) {
        case .listen: if !app.player.isPlaying(place) { app.listen(to: place) }
        case .directions(let mode): app.router.sheet = .directions(place, preferred: mode)
        case nil: break
        }
    }

    /// "Play when a guide opens" in Settings: once for each page, never over another guide, and not
    /// when this one was started by hand already. It may have been paused since.
    private func autoPlay(_ guide: Guide) {
        guard app.settings.autoPlay, !hasAutoPlayed, guide.phase == .ready else { return }
        hasAutoPlayed = true
        if app.player.guide?.id != place.id, app.player.status != .playing, app.player.status != .loading { app.listen(to: place) }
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
                Text("Written by AI from Wikipedia and Google facts, so it can be wrong."
                     + (guide.photos.isEmpty ? "" : " Photos are from Wikimedia Commons."))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if place.rating != nil { GoogleCredit() }
        }
    }
}

// MARK: - Photos

/// Photos across the top, swiped sideways, stretching when pulled down.
struct PlaceHero: View {
    let guide: Guide
    let height: CGFloat

    var body: some View {
        TabView {
            if guide.photos.isEmpty {
                PlaceImage(place: guide.place, isLarge: hasNoPhotos)
            } else {
                ForEach(guide.photos) { photo in
                    PlaceImage(place: guide.place, photoURL: URL(string: photo.url), onPhoto: { Perf.finish(.tapToPhotos, for: guide.id) })
                        .overlay(alignment: .bottom) { credit(photo) }
                }
            }
        }
        .tabViewStyle(.page(indexDisplayMode: guide.photos.count > 1 ? .always : .never))
        .frame(height: height)
        .visualEffect { [height] content, proxy in
            let pull = max(0, proxy.frame(in: .scrollView).minY)
            return content.scaleEffect(1 + pull / height, anchor: .bottom)
        }
        .animation(.appMedium, value: guide.photos.count)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(guide.photos.isEmpty ? "View of \(guide.place.name)" : "\(guide.photos.count) photos of \(guide.place.name)")
    }

    /// The guide is here, or failed, and there are no photos. Until then a big view of the spot isn't
    /// worth making, because photos usually follow within seconds.
    private var hasNoPhotos: Bool { (guide.phase == .ready && !guide.isArriving) || guide.phase.failure != nil }

    /// Who took it and under which license, which Wikimedia Commons asks for.
    @ViewBuilder private func credit(_ photo: PlaceContent.Photo) -> some View {
        let words = [photo.attribution, photo.license].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
        if !words.isEmpty {
            Text(words)
                .font(.caption2)
                .foregroundStyle(.white)
                .lineLimit(2)
                .padding(.horizontal, Space.gutter)
                .padding(.top, 40)
                .padding(.bottom, 32)   // above the page dots
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(LinearGradient(colors: [.clear, .black.opacity(0.7)], startPoint: .top, endPoint: .bottom))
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
                row("Show on map", "map.fill") {
                    app.router.showMap()
                    app.map.focus(on: place)
                }
                Divider().padding(.leading, 56)
                row("Directions", "arrow.triangle.turn.up.right.diamond.fill") { app.router.sheet = .directions(place) }
                if scene != nil {
                    Divider().padding(.leading, 56)
                    row("Look around", "binoculars.fill") { isLookingAround = true }
                }
            }
            .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Radius.card, style: .continuous))
            if let address = place.address {
                Text(address).font(.subheadline).foregroundStyle(.secondary).textSelection(.enabled)
            }
        }
        .task { scene = try? await MKLookAroundSceneRequest(coordinate: place.coordinate).scene }
        .lookAroundViewer(isPresented: $isLookingAround, initialScene: scene)
    }

    private func row(_ title: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: Space.m) {
                Image(systemName: symbol).foregroundStyle(Color.brand).frame(width: 28)
                Text(title).foregroundStyle(.primary)
                Spacer()
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, Space.l)
            .padding(.vertical, Space.s)
            .frame(minHeight: 52)
            .contentShape(.rect)
        }
        .buttonStyle(.pressable)
    }
}
