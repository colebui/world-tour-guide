import MapKit
import SwiftUI

/// iOS takes the title bar away while someone searches, and results would run through the clock. With this one point in
/// its place iOS keeps the strip behind the clock solid. A clear color wouldn't do: iOS only counts what it can see.
private struct ClockStrip: View {
    @Environment(\.isSearching) private var isSearching

    var body: some View {
        if isSearching { Color(.systemBackground).frame(height: 1) }
    }
}

/// Search any place in the world. Before typing: what to browse for, and what was opened lately.
struct SearchView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var textSize
    @State private var completer = SearchCompleter()
    @State private var query = ""
    @State private var results: Results = .none
    @State private var searchTask: Task<Void, Never>?

    private enum Results: Equatable {
        case none, loading
        case failed(PlacesProblem)
        case found([Place])
    }

    var body: some View {
        List {
            switch results {
            case .none where query.isEmpty: browse
            case .none: suggestions
            case .loading: SkeletonText(lines: 6).listRowSeparator(.hidden)
            case .failed(let problem): failed(problem)
            case .found(let places): found(places)
            }
        }
        .listStyle(.plain)
        .safeAreaBar(edge: .top, spacing: 0) { ClockStrip() }
        .navigationTitle("Search")
        .searchable(text: $query, placement: fieldPlacement, prompt: "Places and cities")
        .onSubmit(of: .search, submit)
        .onChange(of: query) { before, _ in
            if before.isEmpty { Journey.log(.searchTyped) }
            searchTask?.cancel()
            results = .none
            completer.update(query: query, near: app.map.visibleRegion)
        }
        .accessibilityIdentifier("search")
    }

    /// In apps built with the iOS 27 SDK the field isn't part of the tab bar any more. It's at the top of the page, and
    /// by default out of sight until someone pulls the page down.
    private var fieldPlacement: SearchFieldPlacement {
        #if compiler(>=6.4)
        if #available(iOS 27, *) { return .navigationBarDrawer(displayMode: .always) }
        #endif
        return .automatic
    }

    // MARK: - Before typing

    @ViewBuilder private var browse: some View {
        // Very large words need the whole width.
        let column = GridItem(textSize.isAccessibilitySize ? .flexible() : .adaptive(minimum: 150), spacing: Space.m)
        Section {
            LazyVGrid(columns: [column], spacing: Space.m) {
                ForEach(Interest.allCases) { interest in
                    BrowseTile(title: interest.label, symbol: interest.symbol, fill: interest.fill) {
                        app.router.push(.interest(interest))
                    }
                }
                BrowseTile(title: "Cities", symbol: "building.2.fill", fill: .brandFill) { app.router.sheet = .cityPicker }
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
            .headerProminence(.increased)
        }
    }

    // MARK: - While typing

    @ViewBuilder private var suggestions: some View {
        ForEach(completer.suggestions, id: \.self) { suggestion in
            Button { choose(suggestion) } label: {
                SuggestionLabel(suggestion: suggestion, symbol: "magnifyingglass")
            }
        }
        Button(action: submit) {
            Label("Search for \u{201C}\(query)\u{201D}", systemImage: "magnifyingglass").labelStyle(.row).foregroundStyle(Color.brand)
        }
    }

    // MARK: - After searching

    @ViewBuilder private func found(_ places: [Place]) -> some View {
        if places.isEmpty {
            ContentUnavailableView.search(text: query).listRowSeparator(.hidden)
        }
        ForEach(places) { place in
            if place.isArea {
                Button {
                    Journey.log(.searchCityPicked)
                    app.explore(place)
                } label: {
                    HStack(spacing: Space.m) {
                        PlaceIcon(category: .other, size: 40).frame(width: 56)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(place.name).font(.body.weight(.medium)).foregroundStyle(Color.primary)
                            Text(place.address ?? "Explore this area").font(.subheadline).foregroundStyle(Color.secondary)
                        }
                    }
                }
            } else {
                PlaceLink(place: place, group: "result") { PlaceRow(place: place, showsAddress: true) }
            }
        }
        if !places.isEmpty { GoogleCredit().listRowSeparator(.hidden) }
    }

    private func failed(_ problem: PlacesProblem) -> some View {
        ContentUnavailableView {
            Label(problem.title(or: "Couldn’t search"), systemImage: "exclamationmark.triangle")
        } description: {
            Text(problem.message)
        } actions: {
            SearchAgainButton(problem: problem) {
                Journey.log(.searchRetried)
                search(query)
            }
            .mainButton()
            .buttonBorderShape(.capsule)
        }
        .listRowSeparator(.hidden)
    }

    // MARK: - Actions

    /// A suggested city becomes the city to explore. A suggested place opens its guide when Google's
    /// first answer has the same name; otherwise everything it found is listed.
    private func choose(_ suggestion: MKLocalSearchCompletion) {
        Journey.log(.searchSuggestionPicked)
        searchTask?.cancel()
        results = .loading
        searchTask = Task {
            if let area = await suggestion.asArea() {
                guard !Task.isCancelled else { return }
                results = .none
                Journey.log(.searchCityPicked)
                app.explore(area)
            } else {
                let text = [suggestion.title, suggestion.subtitle].filter { !$0.isEmpty }.joined(separator: ", ")
                await run(text, openIfNamed: suggestion.title)
            }
        }
    }

    private func submit() {
        Journey.log(.searchSubmitted)
        search(query)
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
            if places.isEmpty { Journey.log(.searchNothingFound) } else { Journey.log(.searchFound, places.count) }
            if let name, let first = places.first, !first.isArea,
               first.name.localizedCaseInsensitiveCompare(name) == .orderedSame {
                app.router.open(first)
            }
        } catch {
            guard !Task.isCancelled else { return }
            Journey.log(.searchFailed)
            results = .failed(PlacesProblem(error))
        }
    }
}

private struct BrowseTile: View {
    let title: String
    let symbol: String
    let fill: Color
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack {
                Text(title).font(.headline).lineLimit(1).minimumScaleFactor(0.7)
                Spacer(minLength: Space.xs)
                Image(systemName: symbol).font(.title2).accessibilityHidden(true)
            }
            .foregroundStyle(.white)
            .padding(.horizontal, Space.l)
            .frame(maxWidth: .infinity, minHeight: 76)
            .background(fill, in: .rect(cornerRadius: Radius.medium, style: .continuous))
        }
        .buttonStyle(.pressable)
    }
}
