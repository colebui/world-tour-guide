import SwiftUI

/// Every hot place in this city, with why it's hot and where that comes from.
struct HotPlacesPage: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let hot = app.heat.hot
        List {
            if hot.isEmpty {
                ContentUnavailableView("Nothing stands out right now", systemImage: "flame",
                                       description: Text("Places show up here when they get a lot more attention than usual."))
                    .listRowBackground(Color.clear)
            } else {
                Section {
                    ForEach(hot) { item in
                        VStack(alignment: .leading, spacing: Space.s) {
                            PlaceLink(place: item.place, group: "hot-page") {
                                VStack(alignment: .leading, spacing: Space.s) {
                                    PlaceRow(place: item.place)
                                    Text(item.reason).font(.subheadline).multilineTextAlignment(.leading)
                                }
                            }
                            SourceLink(name: item.sourceName, url: item.sourceURL)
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
        .navigationSubtitle(app.discover.cityName ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !hot.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Show on map", systemImage: "map") { app.showHotPlacesOnMap() }
                }
            }
        }
        .refreshable { app.heat.refresh(force: true) }
        .accessibilityIdentifier("hotPage")
    }
}

extension AppModel {
    func showHotPlacesOnMap() {
        map.show(heat.hot.map(\.place), named: "Hot right now")
        router.showMap()
    }
}

/// Where something was found. Opens the page itself.
struct SourceLink: View {
    let name: String
    let url: URL?

    var body: some View {
        if let url {
            Link(destination: url) {
                HStack(spacing: 4) {
                    Text(name).lineLimit(1)
                    Image(systemName: "arrow.up.right").imageScale(.small)
                }
                .font(.footnote.weight(.medium))
                .frame(minHeight: 28)
                .contentShape(.rect)
            }
            .buttonStyle(.borderless)
            .accessibilityHint("Opens the source in your browser")
        } else if !name.isEmpty {
            Text(name).font(.footnote).foregroundStyle(.secondary)
        }
    }
}
