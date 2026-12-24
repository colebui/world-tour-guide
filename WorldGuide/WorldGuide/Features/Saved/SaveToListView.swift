import SwiftUI

/// Tick the lists a place belongs in, or start a new one.
struct SaveToListView: View {
    let place: Place
    @Environment(AppModel.self) private var app
    @State private var newName = ""

    var body: some View {
        NavigationStack {
            List {
                Section {
                    row(name: "Favorites", symbol: "heart.fill", tint: .pink, isOn: app.saved.isFavorite(place.id)) {
                        app.saved.toggleFavorite(place)
                    }
                    ForEach(app.saved.customLists) { list in
                        let isOn = list.contains(place.id)
                        row(name: list.name, symbol: "list.bullet", tint: .brand, isOn: isOn) {
                            isOn ? app.saved.remove(place.id, from: list.id) : app.saved.add(place, to: list.id)
                        }
                    }
                }
                Section("New list") {
                    HStack {
                        TextField(suggestedName, text: $newName)
                            .submitLabel(.done)
                            .onSubmit(create)
                            .accessibilityIdentifier("newListName")
                        Button("Create", action: create)
                            .buttonStyle(.borderedProminent)
                            .buttonBorderShape(.capsule)
                    }
                }
            }
            .navigationTitle("Add to list")
            .navigationSubtitle(place.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { DoneButton() }
        }
        .presentationDetents([.medium, .large])
        .sensoryFeedback(.selection, trigger: app.saved.lists.count(where: { $0.contains(place.id) }))
    }

    private var suggestedName: String { app.discover.cityName ?? "My list" }

    private func create() {
        let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        withAnimation(.appMedium) { _ = app.saved.createList(name: name.isEmpty ? suggestedName : name, places: [place]) }
        newName = ""
    }

    private func row(name: String, symbol: String, tint: Color, isOn: Bool, action: @escaping () -> Void) -> some View {
        Button { withAnimation(.appPop) { action() } } label: {
            HStack(spacing: Space.m) {
                Image(systemName: symbol).foregroundStyle(tint).frame(width: 28)
                Text(name).foregroundStyle(.primary)
                Spacer()
                Image(systemName: isOn ? "checkmark.circle.fill" : "circle")
                    .font(.title3)
                    .foregroundStyle(isOn ? Color.brand : Color.secondary)
                    .contentTransition(.symbolEffect(.replace))
            }
        }
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}
