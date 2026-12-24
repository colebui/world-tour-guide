import SwiftUI

/// One list: check places off as you visit them, drag to reorder, swipe to remove.
struct ListDetailView: View {
    let listID: UUID
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var isRenaming = false
    @State private var isDeleting = false
    @State private var newName = ""

    private var list: PlaceList { app.saved.list(listID) ?? PlaceList(id: listID, name: "Favorites") }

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
                    Button("Find places") { app.router.tab = .discover }
                        .buttonStyle(.borderedProminent)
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
        .alert("Rename list", isPresented: $isRenaming) {
            TextField("Name", text: $newName)
            Button("Save") { app.saved.rename(listID, to: newName) }
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog("Delete this list?", isPresented: $isDeleting, titleVisibility: .visible) {
            Button("Delete \(list.name)", role: .destructive) {
                dismiss()
                app.saved.deleteList(listID)
            }
        } message: { Text("The places stay in your other lists.") }
        .sensoryFeedback(.success, trigger: items.count(where: \.isDone)) { before, now in now > before }
    }

    private func row(_ item: SavedItem) -> some View {
        HStack(spacing: Space.m) {
            Button {
                withAnimation(.appMedium) { app.saved.setDone(!item.isDone, placeID: item.id, in: listID) }
            } label: {
                Image(systemName: item.isDone ? "checkmark.circle.fill" : "circle")
                    .font(.title2)
                    .foregroundStyle(item.isDone ? Color.green : Color.secondary)
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: 32, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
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

    private func planDay() {
        let names = list.items.filter { !$0.isDone }.prefix(12).map(\.name)
        let wanted = names.isEmpty ? list.items.prefix(12).map(\.name) : Array(names)
        app.openPlanner(prompt: "Plan a day around these places: \(wanted.joined(separator: ", ")).")
    }

    /// Names with Apple Maps links, so it's useful to someone without the app.
    private var shareText: String {
        let lines = list.items.map { "• \($0.name) \($0.place.mapsLink.absoluteString)" }
        return ([list.name] + lines).joined(separator: "\n")
    }
}
