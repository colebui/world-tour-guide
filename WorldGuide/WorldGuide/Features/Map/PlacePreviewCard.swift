import SwiftUI

/// What appears when a pin is tapped: enough to decide, with the three things people do next. Tapping
/// the card opens the full guide.
struct PlacePreviewCard: View {
    let place: Place
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize

    private var source: String { "preview/\(place.id)" }

    var body: some View {
        let guide = app.guides.guide(for: place)
        VStack(alignment: .leading, spacing: Space.m) {
            Button { app.router.open(place, source: source) } label: {
                HStack(alignment: .top, spacing: Space.m) {
                    PlaceImage(place: place, photoURL: app.guides.photoURL(for: place), onPhoto: { Perf.finish(.tapToPhotos, for: place.id) })
                        .frame(width: 72, height: 72)
                        .clipShape(.rect(cornerRadius: Radius.sheet - Space.m, style: .continuous))
                    VStack(alignment: .leading, spacing: 3) {
                        Text(place.name).font(.title3.bold()).multilineTextAlignment(.leading)
                            .lineLimit(typeSize.isAccessibilitySize ? 3 : 2)
                            .padding(.trailing, 34)   // the X is there, and only there
                        PlaceMeta(place: place).font(.subheadline)
                        if let heat = app.heat.level(for: place.id) { HeatBadge(level: heat) }
                        summary(of: guide)
                    }
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the guide")
            .accessibilityIdentifier("previewCard")

            ActionRow {
                ListenButton(place: place)
            } others: {
                Button { app.router.sheet = .directions(place) } label: {
                    Label("Directions", systemImage: "arrow.triangle.turn.up.right.diamond.fill").fillsButton()
                }
                .buttonStyle(.bordered)
                FavoriteButton(place: place).labelStyle(.loneIcon).buttonStyle(.bordered)
            }
            .buttonBorderShape(.capsule)
            .controlSize(.large)
            .font(.subheadline.weight(.semibold))
        }
        .padding(Space.m)
        .overlay(alignment: .topTrailing) {
            Button {
                Journey.log(.mapCardClosed)
                app.map.selectedID = nil
            } label: {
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
        .id(place.id)
        .task(id: place.id) {
            if app.account.isTodayOpen, app.tokens.balance == nil { await app.tokens.refresh() }   // for what a new guide takes
            await app.guides.glance(at: place)
        }
    }

    /// The first words of the guide, or what a new one takes, and under them whether opening it uses a free day. Both have
    /// their lines from the start, so the card doesn't grow while someone is reaching for a button.
    private func summary(of guide: Guide) -> some View {
        let words = guide.phase.failure.map { "\($0.title). \($0.message)" } ?? guide.text?.summary ?? price(of: guide)
        let cost = cost(of: guide)
        return VStack(alignment: .leading, spacing: 3) {
            Text(words ?? cost ?? " ")   // not empty, or it holds no space
                .lineLimit(2, reservesSpace: true)
                .multilineTextAlignment(.leading)
                .contentTransition(.opacity)
                .frame(maxWidth: .infinity, alignment: .leading)   // the gray lines are as wide as this
                .overlay(alignment: .top) {
                    if guide.phase == .loading, words == nil { SkeletonText(lines: 2, height: 10).padding(.top, 4) }
                }
            if let cost {
                Text(cost).fontWeight(.medium).lineLimit(1).minimumScaleFactor(0.8)
                    .opacity(words == nil ? 0 : 1)
                    .accessibilityHidden(words == nil)
            }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
        .animation(.appMedium, value: guide.phase)
        .onChange(of: guide.text?.summary != nil, initial: true) { _, isThere in
            if isThere { Perf.finish(.tapToFirstWords, for: guide.id) }
        }
    }

    /// Nil when opening the guide uses no free day: it's here already, or today is a day that counts.
    private func cost(of guide: Guide) -> String? {
        guard guide.phase == .idle, !app.account.isTodayOpen, let left = app.account.freeDaysLeft else { return nil }
        return switch left {
        case ..<1: "Its guide is part of World Guide Plus."
        case 1: "Opening it uses your last free day."
        default: "Opening it uses one of your \(left) free days."
        }
    }

    /// On a day that counts, a place without a guide says what it takes to have one written.
    private func price(of guide: Guide) -> String? {
        guard guide.phase == .idle, app.account.isTodayOpen, let prices = app.tokens.balance?.prices,
              let usual = prices[.guide], let famous = prices[.famousGuide] else { return nil }
        return "Opening it can take up to \(usual) tokens, or \(famous) for a famous place."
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
                    ProgressView().controlSize(.small).tint(.white).frame(height: 1)   // only the words count, see LevelLabelStyle
                    Text("Preparing")
                case .playing:
                    Image(systemName: "pause.fill").frame(height: 1)
                    Text("Pause")
                case .paused:
                    Image(systemName: "play.fill").frame(height: 1)
                    Text(app.player.isFinished ? "Play again" : "Resume")
                case .idle:
                    Image(systemName: "headphones").frame(height: 1)
                    Text("Listen")
                }
            }
            .lineLimit(1)
            .fixedSize()
            .frame(maxWidth: .infinity)
        }
        .mainButton()
        .sensoryFeedback(.impact(weight: .light), trigger: status == .playing)
        .accessibilityHint(status != .loading ? "" : app.player.elapsed > 0 ? "Pauses" : "Cancels")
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
            Label(isOn ? "Remove from Favorites" : "Add to Favorites", systemImage: isOn ? "heart.fill" : "heart")
                .foregroundStyle(isOn ? Color.pink : Color.brand)
                .contentTransition(.symbolEffect(.replace))
        }
        .sensoryFeedback(.success, trigger: isOn) { _, now in now }
        .accessibilityIdentifier("favorite")
    }
}
