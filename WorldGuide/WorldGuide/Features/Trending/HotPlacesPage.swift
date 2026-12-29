import SwiftUI

/// Every hot place in this city, with why it's hot and where that comes from.
struct HotPlacesPage: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let hot = app.heat.hotOnPage
        List {
            if hot.isEmpty {
                ContentUnavailableView("Nothing stands out right now", systemImage: "flame",
                                       description: Text("Places show up here when they get a lot more attention than usual."))
                    .listRowBackground(Color.clear)
            } else {
                Section {
                    ForEach(hot) { item in
                        VStack(alignment: .leading, spacing: 0) {
                            PlaceLink(place: item.place, group: "hot-page") {
                                VStack(alignment: .leading, spacing: Space.s) {
                                    PlaceRow(place: item.place)
                                    Text(item.reason).font(.subheadline).multilineTextAlignment(.leading)
                                }
                            }
                            SourceLink(name: item.sourceName, url: item.sourceURL).padding(.bottom, -Space.s)
                        }
                        .swipeActions(edge: .leading) {
                            Button { app.toggleFavorite(item.place) } label: { Label("Favorite", systemImage: "heart.fill") }
                                .tint(.pink)
                        }
                    }
                } footer: {
                    Text(HeatExplanation.text)
                }
            }
        }
        .navigationTitle("Hot right now")
        .subtitle(app.discover.cityName ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !hot.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Show on map", systemImage: "map") {
                        Journey.log(.discoverMapTapped)
                        app.showHotPlacesOnMap()
                    }
                }
            }
        }
        .refreshable {
            Journey.log(.discoverRefreshed)
            await app.heat.reload()
        }
        .accessibilityIdentifier("hotPage")
    }
}

extension AppModel {
    func showHotPlacesOnMap() {
        map.show(heat.hotOnPage.map(\.place), named: "Hot right now")
        router.showMap()
    }
}

/// Where something was found. Opens the page itself.
struct SourceLink: View {
    let name: String
    let url: URL?
    var font = Font.footnote.weight(.medium)
    /// As tall as a finger needs, so leave less space around it.
    private static let height: CGFloat = 44

    var body: some View {
        if let url {
            Link(destination: url) {
                HStack(spacing: 4) {
                    // A web address is one long word. Where it doesn't fit, it goes on after a dot, and
                    // gets smaller if that isn't enough.
                    Text(name.replacing(".", with: ".\u{200B}"))
                        .lineLimit(3)
                        .minimumScaleFactor(0.6)
                        .multilineTextAlignment(.leading)
                    Image(systemName: "arrow.up.right").imageScale(.small)
                }
                .font(font)
                .padding(.vertical, Space.s)   // for when it takes two lines
                .frame(minHeight: Self.height)
                .contentShape(.rect)
            }
            .buttonStyle(.borderless)
            .environment(\.openURL, OpenURLAction { _ in
                Journey.log(.sourceOpened)
                return .systemAction
            })
            .accessibilityLabel("Source: \(name)")
            .accessibilityHint("Opens in your browser")
        } else if !name.isEmpty {
            Text(name).font(font).foregroundStyle(.secondary).frame(minHeight: Self.height)
        }
    }
}
