import SwiftUI

/// What appears when a pin is tapped: enough to decide, with the three things people do next. Tapping
/// the card opens the full guide.
struct PlacePreviewCard: View {
    let place: Place
    @Environment(AppModel.self) private var app

    private var source: String { "preview/\(place.id)" }

    var body: some View {
        let guide = app.guides.guide(for: place)
        VStack(alignment: .leading, spacing: Space.m) {
            Button { app.router.open(place, source: source) } label: {
                HStack(alignment: .top, spacing: Space.m) {
                    PlaceImage(place: place, photoURL: app.guides.photoURL(for: place),
                               snapshotSize: CGSize(width: 144, height: 144))
                        .frame(width: 72, height: 72)
                        .clipShape(.rect(cornerRadius: Radius.sheet - Space.m, style: .continuous))
                    VStack(alignment: .leading, spacing: 3) {
                        Text(place.name).font(.title3.bold()).lineLimit(2).multilineTextAlignment(.leading)
                        PlaceMeta(place: place).font(.subheadline)
                        if let heat = app.heat.level(for: place.id) {
                            HeatBadge(level: heat)
                        } else if let summary = guide.text?.summary {
                            Text(summary).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                                .multilineTextAlignment(.leading)
                                .transition(.opacity)
                        }
                    }
                    Spacer(minLength: 34)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the guide")
            .accessibilityIdentifier("previewCard")

            HStack(spacing: Space.s) {
                ListenButton(place: place)
                Button { app.router.open(place, source: source, action: .directions(.walk)) } label: {
                    Label("Directions", systemImage: "arrow.triangle.turn.up.right.diamond.fill")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                FavoriteButton(place: place).buttonStyle(.bordered)
            }
            .buttonBorderShape(.capsule)
            .controlSize(.large)
            .font(.subheadline.weight(.semibold))
        }
        .padding(Space.m)
        .overlay(alignment: .topTrailing) {
            Button { app.map.selectedID = nil } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.secondary)
                    .frame(width: 30, height: 30)
                    .background(Color.fill, in: .circle)
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .padding(4)
            .accessibilityLabel("Close")
        }
        .glassEffect(.regular, in: .rect(cornerRadius: Radius.sheet))
        .zoomSource(source)
        .animation(.appMedium, value: guide.text?.summary)
        .id(place.id)
    }
}

/// Listen, Pause, or a spinner while the narration is on its way. Same button everywhere.
struct ListenButton: View {
    let place: Place
    @Environment(AppModel.self) private var app

    var body: some View {
        let isCurrent = app.player.guide?.id == place.id
        let status = isCurrent ? app.player.status : .idle
        Button { app.listen(to: place) } label: {
            HStack(spacing: 6) {
                switch status {
                case .loading:
                    ProgressView().controlSize(.small).tint(.white)
                    Text("Preparing")
                case .playing:
                    Image(systemName: "pause.fill")
                    Text("Pause")
                case .paused:
                    Image(systemName: "play.fill")
                    Text("Resume")
                case .idle:
                    Image(systemName: "headphones")
                    Text("Listen")
                }
            }
            .lineLimit(1)
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(.borderedProminent)
        .sensoryFeedback(.impact(weight: .light), trigger: status == .playing)
        .accessibilityIdentifier("listen")
    }
}

/// The heart. One tap saves to Favorites; the confirmation offers other lists.
struct FavoriteButton: View {
    let place: Place
    @Environment(AppModel.self) private var app

    var body: some View {
        let isOn = app.saved.isFavorite(place.id)
        Button { app.toggleFavorite(place) } label: {
            Image(systemName: isOn ? "heart.fill" : "heart")
                .foregroundStyle(isOn ? Color.pink : Color.brand)
                .contentTransition(.symbolEffect(.replace))
        }
        .sensoryFeedback(.success, trigger: isOn) { _, now in now }
        .accessibilityLabel(isOn ? "Remove from Favorites" : "Add to Favorites")
        .accessibilityIdentifier("favorite")
    }
}
