import MapKit
import SwiftUI

/// Search any place in the world. Before typing: what to browse for, and what was opened lately.
struct SearchView: View {
    @Environment(AppModel.self) private var app
    @State private var completer = SearchCompleter()
    @State private var query = ""
    @State private var results: Results = .none
    @State private var searchTask: Task<Void, Never>?

    private enum Results: Equatable {
        case none, loading, failed
        case found([Place])
    }

    var body: some View {
        List {
            switch results {
            case .none where query.isEmpty: browse
            case .none: suggestions
            case .loading: SkeletonText(lines: 6).listRowSeparator(.hidden)
            case .failed: failed
            case .found(let places): found(places)
            }
        }
        .listStyle(.plain)
        .navigationTitle("Search")
        .searchable(text: $query, prompt: "Places and cities")
        .onSubmit(of: .search) { search(query) }
        .onChange(of: query) {
            searchTask?.cancel()
            results = .none
            completer.update(query: query, near: app.map.visibleRegion)
        }
        .accessibilityIdentifier("search")
    }

    // MARK: - Before typing

    @ViewBuilder private var browse: some View {
        Section {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: Space.m)], spacing: Space.m) {
                ForEach(Interest.allCases) { interest in BrowseTile(interest: interest) }
            }
            .listRowInsets(.init(top: Space.s, leading: Space.gutter, bottom: Space.l, trailing: Space.gutter))
            .listRowSeparator(.hidden)
        }
        if !app.recents.places.isEmpty {
            Section("Recently viewed") {
                ForEach(app.recents.places.prefix(6)) { place in
                    PlaceLink(place: place, group: "search-recent") { PlaceRow(place: place) }
                }
            }
        }
    }

    // MARK: - While typing

    @ViewBuilder private var suggestions: some View {
        ForEach(completer.suggestions, id: \.self) { suggestion in
            Button { choose(suggestion) } label: {
                SuggestionLabel(suggestion: suggestion, symbol: "magnifyingglass")
            }
        }
        Button { search(query) } label: {
            Label("Search for \u{201C}\(query)\u{201D}", systemImage: "magnifyingglass").foregroundStyle(Color.brand)
        }
    }

    // MARK: - After searching

    @ViewBuilder private func found(_ places: [Place]) -> some View {
        if places.isEmpty {
            ContentUnavailableView.search(text: query).listRowSeparator(.hidden)
        }
        ForEach(places) { place in
            if place.isArea {
                Button { explore(place) } label: {
                    HStack(spacing: Space.m) {
                        PlaceIcon(category: .other, size: 40).frame(width: 56)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(place.name).font(.body.weight(.medium)).foregroundStyle(.primary)
                            Text(place.address ?? "Explore this area").font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                }
            } else {
                PlaceLink(place: place, group: "result") { PlaceRow(place: place, showsAddress: true) }
            }
        }
        if !places.isEmpty { GoogleCredit().listRowSeparator(.hidden) }
    }

    private var failed: some View {
        ContentUnavailableView {
            Label("Couldn't search", systemImage: "wifi.exclamationmark")
        } description: {
            Text("Check your connection and try again.")
        } actions: {
            Button("Try again") { search(query) }.mainButton().buttonBorderShape(.capsule)
        }
        .listRowSeparator(.hidden)
    }

    // MARK: - Actions

    /// A suggested city becomes the city to explore. A suggested place opens its guide when Google's
    /// first answer has the same name; otherwise everything it found is listed.
    private func choose(_ suggestion: MKLocalSearchCompletion) {
        searchTask?.cancel()
        results = .loading
        searchTask = Task {
            if let area = await suggestion.asArea() {
                guard !Task.isCancelled else { return }
                results = .none
                explore(area)
            } else {
                let text = [suggestion.title, suggestion.subtitle].filter { !$0.isEmpty }.joined(separator: ", ")
                await run(text, openIfNamed: suggestion.title)
            }
        }
    }

    private func search(_ text: String) {
        guard !text.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        searchTask?.cancel()
        results = .loading
        searchTask = Task { await run(text) }
    }

    private func run(_ text: String, openIfNamed name: String? = nil) async {
        do {
            let places = try await app.places.search(text, near: app.map.visibleRegion?.center ?? app.discover.center)
            guard !Task.isCancelled else { return }
            results = .found(places)
            if let name, let first = places.first, !first.isArea,
               first.name.localizedCaseInsensitiveCompare(name) == .orderedSame {
                app.router.open(first)
            }
        } catch {
            if !Task.isCancelled { results = .failed }
        }
    }

    private func explore(_ area: Place) {
        app.explore(area)
        app.router.discoverPath = []
        app.router.tab = .discover
    }
}

private struct BrowseTile: View {
    let interest: Interest
    @Environment(AppModel.self) private var app

    var body: some View {
        Button { app.router.push(.interest(interest)) } label: {
            HStack {
                Text(interest.label).font(.headline).lineLimit(1).minimumScaleFactor(0.7)
                Spacer(minLength: Space.xs)
                Image(systemName: interest.symbol).font(.title2)
            }
            .foregroundStyle(.white)
            .padding(.horizontal, Space.l)
            .frame(maxWidth: .infinity, minHeight: 76)
            .background(interest.fill, in: .rect(cornerRadius: Radius.medium, style: .continuous))
        }
        .buttonStyle(.pressable)
    }
}
