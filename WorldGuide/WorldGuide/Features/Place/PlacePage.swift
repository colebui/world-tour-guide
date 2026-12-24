import MapKit
import SwiftUI

/// A place's full page: photos, the three main actions, the guide, and how to get there.
struct PlacePage: View {
    let place: Place
    @Environment(AppModel.self) private var app
    @State private var titleInBar = false
    @State private var directions: DirectionsRequest?

    struct DirectionsRequest: Identifiable {
        let id = UUID()
        let mode: TransportMode?
    }

    var body: some View {
        let guide = app.guides.guide(for: place)
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                PlaceHero(guide: guide)
                VStack(alignment: .leading, spacing: Space.xl) {
                    header
                    actions
                    PlaceHeatView(place: place)
                    PlaceEventsView(place: place)
                    GuideText(guide: guide)
                    if place.isLocated { GettingThere(place: place) { directions = .init(mode: nil) } }
                    if guide.phase == .ready { credits }
                }
                .padding(.horizontal, Space.gutter)
                .padding(.vertical, Space.l)
                .frame(maxWidth: 720, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
        }
        .ignoresSafeArea(.container, edges: .top)
        .background(Color(.systemBackground))
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y > PlaceHero.height - 40 } action: { _, isPast in
            withAnimation(.appMedium) { titleInBar = isPast }
        }
        .navigationTitle(titleInBar ? place.name : "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
        .sheet(item: $directions) { DirectionsSheet(place: place, preferred: $0.mode) }
        .task(id: place.id) { open() }
        .onChange(of: guide.phase) { _, phase in
            if phase == .ready, app.settings.autoPlay, app.player.guide == nil { app.listen(to: place) }
        }
        .accessibilityIdentifier("placePage")
    }

    private func open() {
        app.guides.load(place)
        app.recents.add(place)
        app.heat.check(place)
        switch app.router.takeAction(for: place.id) {
        case .listen: app.listen(to: place)
        case .directions(let mode): directions = .init(mode: mode)
        case nil: break
        }
    }

    // MARK: - Parts

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(place.name)
                .font(.largeTitle.bold())
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            PlaceMeta(place: place).font(.subheadline)
        }
    }

    private var actions: some View {
        VStack(spacing: Space.m) {
            ListenButton(place: place)
                .buttonBorderShape(.capsule)
                .controlSize(.extraLarge)
                .font(.headline)
            HStack(spacing: Space.s) {
                if place.isLocated {
                    Button { directions = .init(mode: nil) } label: {
                        ActionTile(title: "Directions", symbol: "arrow.triangle.turn.up.right.diamond.fill")
                    }
                    .accessibilityIdentifier("directions")
                }
                let isFavorite = app.saved.isFavorite(place.id)
                Button { app.toggleFavorite(place) } label: {
                    ActionTile(title: isFavorite ? "Saved" : "Save", symbol: isFavorite ? "heart.fill" : "heart", isOn: isFavorite)
                }
                Button { app.router.sheet = .saveTo(place) } label: {
                    ActionTile(title: "Add to list", symbol: "text.badge.plus")
                }
                ShareLink(item: place.mapsLink, subject: Text(place.name), message: Text("Found this on World Guide")) {
                    ActionTile(title: "Share", symbol: "square.and.arrow.up")
                }
            }
            .buttonStyle(.pressable)
        }
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) { FavoriteButton(place: place) }
        ToolbarSpacer(.fixed, placement: .topBarTrailing)
        ToolbarItem(placement: .topBarTrailing) {
            Menu { PlaceMenu(place: place) } label: { Image(systemName: "ellipsis") }
                .accessibilityLabel("More")
        }
    }

    private var credits: some View {
        Text("Written by AI from Wikipedia and Google facts, so it can be wrong. Photos are from Wikimedia Commons.")
            .font(.footnote)
            .foregroundStyle(.secondary)
    }
}

// MARK: - Photos

/// Photos across the top, swiped sideways, stretching when pulled down.
struct PlaceHero: View {
    let guide: Guide
    static let height: CGFloat = 400

    var body: some View {
        TabView {
            if guide.photos.isEmpty {
                PlaceImage(place: guide.place, snapshotSize: CGSize(width: 440, height: 400))
            } else {
                ForEach(guide.photos) { photo in
                    PlaceImage(place: guide.place, photoURL: URL(string: photo.url))
                        .overlay(alignment: .bottomLeading) { credit(photo) }
                }
            }
        }
        .tabViewStyle(.page(indexDisplayMode: guide.photos.count > 1 ? .always : .never))
        .frame(height: Self.height)
        .visualEffect { content, proxy in
            let pull = max(0, proxy.frame(in: .scrollView).minY)
            return content
                .scaleEffect(1 + pull / 400, anchor: .bottom)
        }
        .animation(.appMedium, value: guide.photos.count)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(guide.photos.isEmpty ? "View of \(guide.place.name)" : "\(guide.photos.count) photos of \(guide.place.name)")
    }

    @ViewBuilder private func credit(_ photo: PlaceContent.Photo) -> some View {
        if let name = photo.attribution, !name.isEmpty {
            Text(name)
                .font(.caption2)
                .foregroundStyle(.white)
                .lineLimit(1)
                .shadow(color: .black.opacity(0.6), radius: 3)
                .padding(.horizontal, Space.gutter)
                .padding(.bottom, 30)
        }
    }
}

// MARK: - Where it is

/// A view of the spot from Apple Maps, with Look Around when there's street imagery.
private struct GettingThere: View {
    let place: Place
    let onDirections: () -> Void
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
                row("Directions", "arrow.triangle.turn.up.right.diamond.fill", action: onDirections)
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
            .frame(minHeight: 52)
            .contentShape(.rect)
        }
        .buttonStyle(.pressable)
    }
}
