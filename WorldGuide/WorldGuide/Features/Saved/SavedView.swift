import SwiftUI

/// Favorites, the person's own lists, and what they looked at lately.
struct SavedView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var isNamingList = false
    @State private var newName = ""

    var body: some View {
        List {
            if isEmpty {
                empty
            } else {
                Section {
                    NavigationLink(value: Route.list(PlaceList.favoritesID)) {
                        ListLabel(name: "Favorites", places: app.saved.favorites.map(\.place), isFavorites: true)
                    }
                    ForEach(app.saved.customLists) { CustomListRow(list: $0) }
                        .onMove { app.saved.moveCustomLists(from: $0, to: $1) }
                }
                if !app.recents.places.isEmpty { recents }
            }
        }
        .navigationTitle("Saved")
        .toolbar { toolbar }
        .asksForName("New list", button: "Create", name: $newName, isPresented: $isNamingList) {
            app.saved.createList(name: newName)
        }
        .accessibilityIdentifier("saved")
    }

    private var isEmpty: Bool {
        app.saved.favorites.isEmpty && app.saved.customLists.isEmpty && app.recents.places.isEmpty
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if app.saved.customLists.count > 1 {
            ToolbarItem(placement: .topBarLeading) { EditButton() }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Button("New list", systemImage: "plus") {
                Journey.log(.listNewTapped)
                newName = ""
                isNamingList = true
            }
        }
        ToolbarSpacer(.fixed, placement: .topBarTrailing)
        ToolbarItem(placement: .topBarTrailing) { ProfileButton() }
    }

    private var empty: some View {
        ContentUnavailableView {
            Label("Nothing saved yet", systemImage: "heart")
        } description: {
            Text("Tap the heart on any place to keep it here.")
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
    }

    private var recents: some View {
        Section {
            ForEach(app.recents.places) { place in
                PlaceLink(place: place, group: "recent") { PlaceRow(place: place) }
                    .swipeActions {
                        Button(role: .destructive) {
                            Journey.log(.recentRemoved)
                            app.recents.remove(place)
                        } label: { Label("Remove", systemImage: "trash") }
                    }
            }
        } header: {
            // Like the lists above: very large words need the whole width.
            let isLarge = typeSize.isAccessibilitySize
            let layout = isLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout())
            layout {
                Text("Recently viewed")
                if !isLarge { Spacer() }
                Button {
                    Journey.log(.recentCleared)
                    withAnimation(.appMedium) { app.recents.clear() }
                } label: {
                    Text("Clear").font(.subheadline).frame(minWidth: 44, minHeight: 44, alignment: .trailing).contentShape(.rect)
                }
                .accessibilityLabel("Clear recently viewed")
            }
        } footer: {
            Text("This list stays on this device.").font(.footnote)   // iOS's own stops growing with very large text
        }
        .headerProminence(.increased)
    }
}

/// A list the person made. Swipe it to rename or delete.
private struct CustomListRow: View {
    let list: PlaceList
    @Environment(AppModel.self) private var app
    @State private var isRenaming = false
    @State private var isDeleting = false
    @State private var newName = ""

    var body: some View {
        NavigationLink(value: Route.list(list.id)) {
            ListLabel(name: list.name, places: list.items.map(\.place))
        }
        .swipeActions {
            // Not marked as destructive: the row would slide away before the question is answered.
            Button("Delete", systemImage: "trash") { isDeleting = true }.tint(.red)
            Button("Rename", systemImage: "pencil") {
                newName = list.name
                isRenaming = true
            }
            .tint(.orange)
        }
        .asksForName("Rename list", button: "Save", name: $newName, isPresented: $isRenaming) {
            app.saved.rename(list.id, to: newName)
        }
        .confirmsDeleting(list, isPresented: $isDeleting) { app.saved.deleteList(list.id) }
    }
}

/// A list's name with a photo of one of its places. Without one, and always for Favorites, a symbol.
private struct ListLabel: View {
    let name: String
    let places: [Place]
    var isFavorites = false
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // Like PlaceRow: very large words need the whole width.
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.s))
                                                  : AnyLayout(HStackLayout(spacing: Space.m))
        layout {
            Group {
                if let cover {
                    PlaceImage(place: cover.place, photoURL: cover.photo)
                } else {
                    Image(systemName: isFavorites ? "heart.fill" : "list.bullet")
                        .font(.system(size: 26, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background((isFavorites ? Color.pink : .brandFill).gradient)
                }
            }
            .frame(width: 56, height: 56)
            .clipShape(.rect(cornerRadius: Radius.small, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(.body.weight(.medium)).lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                Text(places.isEmpty ? "No places yet" : "^[\(places.count) place](inflect: true)")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }

    private var cover: (place: Place, photo: URL)? {
        guard !isFavorites else { return nil }
        return places.lazy.compactMap { place in app.guides.photoURL(for: place).map { (place, $0) } }.first
    }
}
