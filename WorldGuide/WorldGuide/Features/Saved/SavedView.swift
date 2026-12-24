import SwiftUI

/// Favorites, the person's own lists, and what they looked at lately.
struct SavedView: View {
    @Environment(AppModel.self) private var app
    @State private var isNamingList = false
    @State private var newName = ""
    @State private var renaming: PlaceList?
    @State private var deleting: PlaceList?

    var body: some View {
        List {
            if isEmpty {
                empty
            } else {
                Section {
                    NavigationLink(value: Route.list(PlaceList.favoritesID)) {
                        ListLabel(name: "Favorites", places: app.saved.favorites.map(\.place), symbol: "heart.fill", tint: .pink)
                    }
                    ForEach(app.saved.customLists) { list in
                        NavigationLink(value: Route.list(list.id)) {
                            ListLabel(name: list.name, places: list.items.map(\.place), symbol: "list.bullet", tint: .brand)
                        }
                        .swipeActions {
                            Button(role: .destructive) { deleting = list } label: { Label("Delete", systemImage: "trash") }
                            Button { rename(list) } label: { Label("Rename", systemImage: "pencil") }.tint(.orange)
                        }
                    }
                    .onMove { app.saved.moveCustomLists(from: $0, to: $1) }
                }
                if !app.recents.places.isEmpty { recents }
            }
        }
        .navigationTitle("Saved")
        .toolbar { toolbar }
        .alert("New list", isPresented: $isNamingList) {
            TextField("Name", text: $newName)
            Button("Create") { app.saved.createList(name: newName) }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Rename list", isPresented: Binding { renaming != nil } set: { if !$0 { renaming = nil } }, presenting: renaming) { list in
            TextField("Name", text: $newName)
            Button("Save") { app.saved.rename(list.id, to: newName) }
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog("Delete this list?", isPresented: Binding { deleting != nil } set: { if !$0 { deleting = nil } },
                            titleVisibility: .visible, presenting: deleting) { list in
            Button("Delete \(list.name)", role: .destructive) { app.saved.deleteList(list.id) }
        } message: { _ in Text("The places stay in your other lists.") }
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
            Button("Find places") { app.router.tab = .discover }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
        }
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    private var recents: some View {
        Section {
            ForEach(app.recents.places.prefix(8)) { place in
                PlaceLink(place: place, group: "recent") { PlaceRow(place: place) }
                    .swipeActions {
                        Button(role: .destructive) { app.recents.remove(place) } label: { Label("Remove", systemImage: "trash") }
                    }
            }
        } header: {
            HStack {
                Text("Recently viewed")
                Spacer()
                Button("Clear") { withAnimation(.appMedium) { app.recents.clear() } }.font(.subheadline)
            }
        } footer: {
            Text("Only on this iPhone.")
        }
    }

    private func rename(_ list: PlaceList) {
        newName = list.name
        renaming = list
    }
}

/// A list's name with its first pictures.
private struct ListLabel: View {
    let name: String
    let places: [Place]
    let symbol: String
    let tint: Color
    @Environment(AppModel.self) private var app

    var body: some View {
        HStack(spacing: Space.m) {
            Group {
                if let first = places.first {
                    PlaceImage(place: first, photoURL: app.guides.photoURL(for: first), snapshotSize: CGSize(width: 112, height: 112))
                } else {
                    Image(systemName: symbol).font(.title3.weight(.semibold)).foregroundStyle(.white)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(tint.gradient)
                }
            }
            .frame(width: 56, height: 56)
            .clipShape(.rect(cornerRadius: Radius.small, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                Label(name, systemImage: symbol)
                    .labelStyle(ListTitleStyle(tint: tint))
                Text(places.isEmpty ? "No places yet" : "^[\(places.count) place](inflect: true)")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }
}

private struct ListTitleStyle: LabelStyle {
    let tint: Color

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 6) {
            configuration.title.font(.body.weight(.medium)).lineLimit(1)
            configuration.icon.font(.caption.weight(.semibold)).foregroundStyle(tint)
        }
    }
}
