import SwiftUI

/// A place's category icon on its color, like the badges in Settings and Maps.
struct PlaceIcon: View {
    let category: PlaceCategory
    var size: CGFloat = 32

    var body: some View {
        Image(systemName: category.symbol)
            .font(.system(size: size * 0.46, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(category.tint.gradient, in: .rect(cornerRadius: size * 0.27, style: .continuous))
            .accessibilityHidden(true)
    }
}

/// A picture of a place: its guide photo when there is one, otherwise a free view of the spot from
/// Apple Maps, otherwise its icon on its color. Fills whatever frame it's given.
struct PlaceImage: View {
    let place: Place
    var photoURL: URL?
    /// Smaller pictures are cheaper to make. Use the size it will be shown at.
    var snapshotSize = CGSize(width: 260, height: 170)

    @State private var snapshot: UIImage?

    var body: some View {
        Color.clear
            .overlay {
                if let photoURL {
                    RemoteImage(url: photoURL) { fallback }
                } else {
                    fallback
                }
            }
            .clipped()
            .task(id: place.id) {
                guard photoURL == nil, snapshot == nil else { return }
                let image = await PlaceSnapshots.shared.image(for: place, size: snapshotSize)
                guard !Task.isCancelled else { return }
                withAnimation(.appMedium) { snapshot = image }
            }
            .accessibilityHidden(true)
    }

    @ViewBuilder private var fallback: some View {
        if let snapshot {
            Image(uiImage: snapshot).resizable().scaledToFill()
        } else {
            ZStack {
                Rectangle().fill(place.category.tint.gradient)
                Image(systemName: place.category.symbol)
                    .font(.title.weight(.semibold))
                    .foregroundStyle(.white.opacity(0.85))
            }
        }
    }
}

/// "★ 4.7 · Museum · 0.4 mi" with whatever parts are known.
struct PlaceMeta: View {
    let place: Place
    var showsKind = true
    @Environment(AppModel.self) private var app

    var body: some View {
        HStack(spacing: 4) {
            if let rating = place.rating {
                Image(systemName: "star.fill").foregroundStyle(.yellow).imageScale(.small)
                Text(rating, format: .number.precision(.fractionLength(1))).monospacedDigit()
                if showsKind || distance != nil { Text("·") }
            }
            if showsKind { Text(place.kindLabel) }
            if let distance {
                if showsKind { Text("·") }
                Text(distance)
            }
        }
        .lineLimit(1)
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken)
    }

    private var distance: String? { app.here.distanceText(to: place) }

    private var spoken: String {
        var parts: [String] = []
        if let rating = place.rating {
            parts.append("Rated \(rating.formatted(.number.precision(.fractionLength(1)))) out of 5")
        }
        if showsKind { parts.append(place.kindLabel) }
        if let distance { parts.append("\(distance) away") }
        return parts.joined(separator: ", ")
    }
}

/// A place in a list: picture, name, details.
struct PlaceRow: View {
    let place: Place
    var isDimmed = false
    @Environment(AppModel.self) private var app

    var body: some View {
        HStack(spacing: Space.m) {
            PlaceImage(place: place, photoURL: app.guides.photoURL(for: place),
                       snapshotSize: CGSize(width: 112, height: 112))
                .frame(width: 56, height: 56)
                .clipShape(.rect(cornerRadius: Radius.small, style: .continuous))
                .opacity(isDimmed ? 0.5 : 1)
            VStack(alignment: .leading, spacing: 3) {
                Text(place.name)
                    .font(.body.weight(.medium))
                    .foregroundStyle(isDimmed ? .secondary : .primary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                PlaceMeta(place: place).font(.subheadline)
            }
            Spacer(minLength: 0)
            if let heat = app.heat.level(for: place.id) { HeatBadge(level: heat) }
        }
        .contentShape(.rect)
    }
}

/// A place in a sideways-scrolling row: a big picture with the name underneath.
struct PlaceCard: View {
    let place: Place
    @ScaledMetric(relativeTo: .headline) private var width: CGFloat = 236
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s) {
            PlaceImage(place: place, photoURL: app.guides.photoURL(for: place),
                       snapshotSize: CGSize(width: 260, height: 170))
                .frame(width: min(width, 320), height: 152)
                .clipShape(.rect(cornerRadius: Radius.card, style: .continuous))
                .overlay(alignment: .topLeading) {
                    if let heat = app.heat.level(for: place.id) {
                        HeatBadge(level: heat)
                            .background(Color.surface, in: .capsule)
                            .padding(Space.s)
                    }
                }
            VStack(alignment: .leading, spacing: 2) {
                Text(place.name).font(.headline).lineLimit(1).foregroundStyle(.primary)
                PlaceMeta(place: place).font(.subheadline)
            }
            .padding(.horizontal, 2)
        }
        .frame(width: min(width, 320), alignment: .leading)
        .contentShape(.rect)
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
    var isOn = false

    var body: some View {
        VStack(spacing: 5) {
            Image(systemName: symbol)
                .font(.title3.weight(.semibold))
                .contentTransition(.symbolEffect(.replace))
                .frame(height: 24)
            Text(title).font(.caption.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.8)
        }
        .foregroundStyle(isOn ? AnyShapeStyle(.white) : AnyShapeStyle(Color.brand))
        .frame(maxWidth: .infinity, minHeight: 60)
        .background(isOn ? AnyShapeStyle(Color.brand) : AnyShapeStyle(Color.brand.opacity(0.12)),
                    in: .rect(cornerRadius: Radius.medium, style: .continuous))
        .contentShape(.rect)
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
