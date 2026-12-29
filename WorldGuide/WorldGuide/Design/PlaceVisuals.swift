import SwiftUI

/// A white symbol on its color, like the badges in Settings and Maps.
struct IconTile: View {
    let symbol: String
    let tint: Color
    var size: CGFloat = 32

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: size * 0.46, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(tint.gradient, in: .rect(cornerRadius: size * 0.27, style: .continuous))
            .accessibilityHidden(true)
    }
}

/// A place's category icon.
struct PlaceIcon: View {
    let category: PlaceCategory
    var size: CGFloat = 32

    var body: some View { IconTile(symbol: category.symbol, tint: category.tint, size: size) }
}

/// A picture of a place: its guide photo when there is one, otherwise a free view of the spot from
/// Apple Maps, otherwise its icon on its color. Fills whatever frame it's given. The small pictures
/// in lists skip Apple Maps: a square that small cuts Apple's name in the corner in half.
struct PlaceImage: View {
    let place: Place
    var photoURL: URL?
    /// For a big picture: asks Apple for one of exactly this size. The small one is shown until it's there.
    var isLarge = false
    /// The height to ask for when the view grows under a finger. Otherwise every point of the pull asks for another picture.
    var height: CGFloat?
    /// Called once the photo is on screen.
    var onPhoto: () -> Void = {}

    @State private var bounds = CGSize.zero
    @State private var snapshot: Snapshot?
    /// A photo that couldn't be loaded, so Apple Maps has to do.
    @State private var failedURL: URL?

    /// Keeps the picture with its place, because SwiftUI can give this view another place to show.
    private struct Snapshot {
        let request: Request
        let image: UIImage
    }

    private struct Request: Equatable {
        let placeID: String
        let size: PlaceSnapshots.Size
        let isNeeded: Bool
    }

    var body: some View {
        let hasPhoto = photoURL != nil && photoURL != failedURL
        let request = Request(placeID: place.id, size: size, isNeeded: !hasPhoto && hasRoomForMap(bounds))
        Color.clear
            .onGeometryChange(for: CGSize.self) { $0.size } action: { bounds = $0 }
            .overlay {
                if let photoURL {
                    RemoteImage(url: photoURL, onShown: onPhoto, onFailed: { failedURL = photoURL }) { fallback }
                } else {
                    fallback
                }
            }
            .clipped()
            .task(id: request) {
                guard request.isNeeded, snapshot?.request != request else { return }
                // The same place in another size: an iPad's window is being resized. Ask once that's done.
                if snapshot?.request.placeID == place.id { try? await Task.sleep(for: .seconds(0.3)) }
                guard !Task.isCancelled, let image = await PlaceSnapshots.shared.image(for: place, size: request.size),
                      !Task.isCancelled else { return }
                withAnimation(.appMedium) { snapshot = Snapshot(request: request, image: image) }
            }
            .accessibilityHidden(true)
    }

    private var size: PlaceSnapshots.Size {
        isLarge && bounds.width > 0 ? .exact(CGSize(width: bounds.width, height: height ?? bounds.height)) : .small
    }

    private var picture: UIImage? {
        if let snapshot, snapshot.request.placeID == place.id { return snapshot.image }
        return PlaceSnapshots.shared.ready(for: place, size: size)
    }

    private func hasRoomForMap(_ space: CGSize) -> Bool { space.width > 100 }

    private var fallback: some View {
        GeometryReader { proxy in
            let space = proxy.size
            if let picture, hasRoomForMap(space) {
                // The place is in the middle and Apple's name at the bottom. Keeps both, unless the
                // frame is so wide (in landscape) that only the place fits.
                let cut = space.width * picture.size.height / picture.size.width - space.height
                Image(uiImage: picture).resizable().scaledToFill()
                    .frame(width: space.width, height: space.height, alignment: cut < space.height / 2 ? .bottom : .center)
            } else {
                Image(systemName: place.category.symbol)
                    .font(.system(size: min(min(space.width, space.height) * 0.46, 72), weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: space.width, height: space.height)
                    .background(place.category.tint.gradient)
            }
        }
    }
}

/// "★ 4.7 · Museum · 0.4 mi" with whatever parts are known.
struct PlaceMeta: View {
    let place: Place
    /// Adds how many people rated it, where there's room.
    var showsVotes = false
    /// For when it takes several lines.
    var alignment = TextAlignment.leading
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        line
            .foregroundStyle(.secondary)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(spoken)
    }

    /// One line, where a long kind is cut short so the distance isn't. With room for more lines, or
    /// in very large text, it's one text that can wrap.
    @ViewBuilder private var line: some View {
        if showsVotes || textSize.isAccessibilitySize {
            // The number and its unit stay on one line, and no line starts with a dot.
            let parts = [stars, Text(place.kindLabel), distance.map { Text($0.replacing(" ", with: "\u{00A0}")) }].compactMap { $0 }
            parts.dropFirst().reduce(parts[0]) { Text("\($0)\u{00A0}· \($1)") }
                .multilineTextAlignment(alignment)
                .fixedSize(horizontal: false, vertical: true)   // or a list's row can cut it short
        } else {
            HStack(spacing: 4) {
                if let stars { stars; Text("·") }
                Text(place.kindLabel).layoutPriority(-1)
                if let distance { Text("·"); Text(distance) }
            }
            .lineLimit(1)
        }
    }

    private var distance: String? { app.here.distanceText(to: place) }
    private var rating: String? { place.rating?.formatted(.number.precision(.fractionLength(1))) }
    private var votes: Int? { showsVotes ? place.ratingCount : nil }

    private var stars: Text? {
        guard let rating else { return nil }
        let star = Text(Image(systemName: "star.fill")).foregroundStyle(.yellow)
        let votes = votes.map { " (\($0.formatted(.number.notation(.compactName))))" } ?? ""
        return Text("\(star) \(rating)\(votes)")
    }

    private var spoken: String {
        var parts: [String] = []
        if let rating {
            parts.append("Rated \(rating) out of 5" + (votes.map { " by \($0.formatted()) people" } ?? ""))
        }
        parts.append(place.kindLabel)
        if let distance { parts.append("\(distance) away") }
        return parts.joined(separator: ", ")
    }
}

/// Google asks for its name wherever its ratings are shown.
struct GoogleCredit: View {
    /// When there are well-known places too.
    var alsoWikipedia = false

    var body: some View {
        Text("Places and ratings from \(alsoWikipedia ? "Wikipedia and " : "")Google Maps").font(.footnote).foregroundStyle(.secondary)
    }
}

/// What helps when Google couldn't be asked for places: more tokens, or another try.
struct SearchAgainButton: View {
    let problem: PlacesProblem
    let retry: () -> Void
    @Environment(AppModel.self) private var app

    var body: some View {
        if problem.isOutOfTokens {
            Button("See your tokens") { app.router.sheet = .tokens }
        } else {
            Button("Try again", action: retry)
        }
    }
}

/// A place in a list: picture, name, details.
struct PlaceRow: View {
    let place: Place
    var isDimmed = false
    /// For search results, where two places can have the same name.
    var showsAddress = false
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // Very large words need the whole width, or long names break in the middle of a word.
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.s))
                                                  : AnyLayout(HStackLayout(spacing: Space.m))
        layout {
            PlaceImage(place: place, photoURL: app.guides.photoURL(for: place))
                .frame(width: 56, height: 56)
                .clipShape(.rect(cornerRadius: Radius.small, style: .continuous))
                .opacity(isDimmed ? 0.5 : 1)
            VStack(alignment: .leading, spacing: 3) {
                Text(place.name)
                    .font(.body.weight(.medium))
                    .foregroundStyle(isDimmed ? .secondary : .primary)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    .multilineTextAlignment(.leading)
                PlaceMeta(place: place).font(.subheadline)
                if showsAddress, let address = place.address {
                    Text(address).font(.footnote).foregroundStyle(.secondary).lineLimit(2).multilineTextAlignment(.leading)
                }
                // Next to the name it would squeeze it.
                if let heat = app.heat.level(for: place.id) { HeatBadge(level: heat).padding(.top, 2) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .contentShape(.rect)
        .onAppear { app.guides.prefetch([place]) }
    }
}

/// A place in a sideways-scrolling row: a big picture with the name underneath.
struct PlaceCard: View {
    let place: Place
    /// Why it's here, under the details.
    var note: String?
    /// Room for "★ 4.6 · Historical landmark · 0.4 mi", which most sights have.
    static let width: CGFloat = 260
    @ScaledMetric(relativeTo: .headline) private var width = PlaceCard.width
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s) {
            PlaceImage(place: place, photoURL: app.guides.photoURL(for: place))
                .frame(width: min(width, 320), height: Self.pictureHeight)
                .clipShape(.rect(cornerRadius: Radius.card, style: .continuous))
                .overlay(alignment: .topLeading) {
                    if let heat = app.heat.level(for: place.id) {
                        HeatBadge(level: heat)
                            .background(Color.surface, in: .capsule)
                            .padding(Space.s)
                    }
                }
            // The same height on every card, because the row is as high as its first ones. Unseen lines
            // hold that space, so what a short name leaves over is at the bottom and not in between.
            ZStack(alignment: .topLeading) {
                Self.words(Text(" "), Text(" "), note.map { _ in Text(" ") }, typeSize, holdsSpace: true).hidden()
                Self.words(Text(place.name).foregroundStyle(.primary), PlaceMeta(place: place), note.map { Text($0) }, typeSize, holdsSpace: false)
            }
            .multilineTextAlignment(.leading)
            .padding(.horizontal, 2)
        }
        .frame(width: min(width, 320), alignment: .leading)
        .contentShape(.rect)
        .onAppear { app.guides.prefetch([place]) }
    }

    private static let pictureHeight: CGFloat = 152

    /// As high as a card without a note, in every text size. It's there while the cards are on their way, so nothing
    /// moves when they come.
    static func space(_ typeSize: DynamicTypeSize) -> some View {
        VStack(spacing: Space.s) {
            Color.clear.frame(height: pictureHeight)
            words(Text(" "), Text(Image(systemName: "star.fill")), nil, typeSize, holdsSpace: true).hidden()   // a star makes its line a little higher
        }
    }

    private static func words(_ name: some View, _ details: some View, _ note: Text?, _ typeSize: DynamicTypeSize, holdsSpace: Bool) -> some View {
        let isLarge = typeSize.isAccessibilitySize
        return VStack(alignment: .leading, spacing: 2) {
            name.font(.headline).lineLimit(isLarge ? 2 : 1, reservesSpace: holdsSpace)
            details.font(.subheadline).lineLimit(isLarge ? 4 : 1, reservesSpace: holdsSpace)
            note?.font(.footnote).foregroundStyle(.secondary).lineLimit(isLarge ? 4 : 2, reservesSpace: holdsSpace).padding(.top, 4)
        }
    }
}

/// A title with an optional arrow into a fuller page, like the App Store's section headers.
struct SectionTitle: View {
    let title: String
    var action: (() -> Void)?

    var body: some View {
        if let action {
            Button(action: action) {
                HStack(spacing: 5) {
                    Text(title).font(.title2.bold()).foregroundStyle(.primary)
                    Image(systemName: "chevron.right").font(.headline).foregroundStyle(.secondary)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.pressable)
            .accessibilityAddTraits(.isHeader)
            .accessibilityHint("Shows all")
        } else {
            Text(title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
        }
    }
}

/// An icon over a word, for the row of actions on a place, like the buttons on an Apple Maps card.
struct ActionTile: View {
    let title: String
    let symbol: String
    /// On a gray page a violet shade is all but invisible, so there it's as white as the cards.
    var isOnGray = false
    @ScaledMetric(relativeTo: .title3) private var iconHeight: CGFloat = 24

    var body: some View {
        VStack(spacing: 5) {
            Image(systemName: symbol).font(.title3.weight(.semibold)).frame(height: iconHeight)
            Text(title).font(.caption.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.8)
        }
        .foregroundStyle(Color.brand)
        .padding(.vertical, Space.s)
        .frame(maxWidth: .infinity, minHeight: 60)
        .background(isOnGray ? Color.surface : Color.brandTint)
        .background(Color(.systemBackground))
        .clipShape(.rect(cornerRadius: Radius.medium, style: .continuous))
        .contentShape(.rect)
    }
}

/// Action tiles side by side, or one below the other when very large text needs the room.
struct ActionTiles<Content: View>: View {
    @ViewBuilder var content: () -> Content
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        let layout = textSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(spacing: Space.s)) : AnyLayout(HStackLayout(spacing: Space.s))
        layout(content).buttonStyle(.pressable)
    }
}

/// World Guide's mark: a map pin that talks, on brand violet. Same shape as the app icon.
struct BrandMark: View {
    var size: CGFloat = 88

    var body: some View {
        Image("BrandMark")
            .resizable()
            .scaledToFit()
            .foregroundStyle(.white)
            .padding(size * 0.2)
            .frame(width: size, height: size)
            .background(LinearGradient.brand, in: .rect(cornerRadius: size * 0.225, style: .continuous))
            .accessibilityHidden(true)
    }
}
