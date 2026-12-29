import SwiftUI

/// One list: check places off as you visit them, drag to reorder, swipe to remove.
struct ListDetailView: View {
    let listID: UUID
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var isRenaming = false
    @State private var isDeleting = false
    @State private var newName = ""
    /// The list as it was last, so a deleted one keeps its looks while its page slides away.
    @State private var lastSeen: PlaceList?

    /// Favorites doesn't exist until the first heart.
    private var list: PlaceList { app.saved.list(listID) ?? lastSeen ?? PlaceList(id: listID, name: "Favorites") }

    var body: some View {
        let items = list.items
        List {
            if items.isEmpty {
                ContentUnavailableView {
                    Label("No places yet", systemImage: list.isFavorites ? "heart" : "text.badge.plus")
                } description: {
                    Text(list.isFavorites ? "Tap the heart on any place to keep it here."
                                          : "Open a place and choose Add to list.")
                } actions: {
                    Button("Find places") {
                        Journey.log(.listFindPlacesTapped)
                        app.router.tab = .discover
                    }
                        .mainButton()
                        .buttonBorderShape(.capsule)
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            } else {
                Section {
                    ForEach(items) { item in row(item) }
                        .onMove { app.saved.moveItems(in: listID, from: $0, to: $1) }
                        .onDelete { offsets in
                            for item in offsets.map({ items[$0] }) { app.saved.remove(item.id, from: listID) }
                        }
                } header: {
                    let visited = items.count(where: \.isDone)
                    if visited > 0 { Text("\(visited) of \(items.count) visited").contentTransition(.numericText()) }
                }
                Button("Plan a day with these", systemImage: "sparkles", action: planDay)
            }
        }
        .navigationTitle(list.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
        .asksForName("Rename list", button: "Save", name: $newName, isPresented: $isRenaming) {
            app.saved.rename(listID, to: newName)
        }
        .confirmsDeleting(list, isPresented: $isDeleting) { app.saved.deleteList(listID) }
        .onChange(of: app.saved.list(listID), initial: true) { _, list in
            if let list { lastSeen = list }
            else if listID != PlaceList.favoritesID { dismiss() }   // deleted here or on another device
        }
        .sensoryFeedback(.success, trigger: items.count(where: \.isDone)) { before, now in now > before }
    }

    private func row(_ item: SavedItem) -> some View {
        // Very large words need the whole width, so there the circle is on the other side of the picture.
        let layout = typeSize.isAccessibilitySize ? AnyLayout(ZStackLayout(alignment: .topTrailing))
                                                  : AnyLayout(HStackLayout(spacing: Space.xs))
        return layout {
            Button {
                withAnimation(.appMedium) { app.saved.setDone(!item.isDone, placeID: item.id, in: listID) }
            } label: {
                Image(systemName: item.isDone ? "checkmark.circle.fill" : "circle")
                    .font(.title2)
                    .foregroundStyle(item.isDone ? Color.green : Color.secondary)
                    .contentTransition(.symbolEffect(.replace))
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .zIndex(1)   // above the place, or that would get the taps
            .accessibilityLabel(item.isDone ? "Visited" : "Not visited")
            .accessibilityHint("Marks \(item.name) as visited or not")
            PlaceLink(place: item.place, group: "list-\(listID)") { PlaceRow(place: item.place, isDimmed: item.isDone) }
        }
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if !list.items.isEmpty {
            ToolbarItem(placement: .topBarTrailing) { EditButton() }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Menu("More", systemImage: "ellipsis") {
                if !list.items.isEmpty {
                    Button("Show on map", systemImage: "map") {
                        Journey.log(.listMapTapped)
                        app.map.show(list.items.map(\.place), named: list.name)
                        app.router.showMap()
                    }
                    ShareLink(item: shareText) { Label("Share list", systemImage: "square.and.arrow.up") }
                }
                if !list.isFavorites {
                    Button("Rename", systemImage: "pencil") {
                        newName = list.name
                        isRenaming = true
                    }
                    Button("Delete list", systemImage: "trash", role: .destructive) { isDeleting = true }
                }
            }
        }
    }

    /// Plans around the places not visited yet, or all of them when every one is.
    private func planDay() {
        Journey.log(.listPlanTapped)
        let open = list.items.filter { !$0.isDone }
        let places = (open.isEmpty ? list.items : open).prefix(12).map(\.place)
        app.openPlanner(prompt: "Plan a day around these places: \(places.map(\.name).joined(separator: ", ")).", places: places)
    }

    /// Names with Apple Maps links, so it's useful to someone without the app.
    private var shareText: String {
        let lines = list.items.map { "• \($0.name) \($0.place.mapsLink.absoluteString)" }
        return ([list.name] + lines).joined(separator: "\n")
    }
}
