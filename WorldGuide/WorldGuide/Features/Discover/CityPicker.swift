import CoreLocation
import MapKit
import SwiftUI

/// Pick a city to explore. Well-known ones are one tap away; typing finds any other.
struct CityPicker: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var completer = SearchCompleter(citiesOnly: true)
    @State private var query = ""
    @State private var isFinding = false
    @State private var couldNotFind = false
    @ScaledMetric private var symbolWidth = RowSymbol.width

    var body: some View {
        NavigationStack {
            List {
                if query.isEmpty {
                    if app.here.coordinate != nil {
                        Button {
                            Journey.log(.cityHomeTapped)
                            app.returnHome()
                            dismiss()
                        } label: {
                            Label {
                                VStack(alignment: .leading, spacing: 1) {
                                    Text("My location").foregroundStyle(Color.primary)
                                    if let city = app.here.city { Text(city).font(.subheadline).foregroundStyle(Color.secondary) }
                                }
                            } icon: { Image(systemName: "location.fill").foregroundStyle(Color.brand) }
                                .labelStyle(.row)
                        }
                    }
                    Section("Popular cities") {
                        ForEach(City.popular) { city in
                            Button {
                                Journey.log(.cityPopularPicked)
                                explore(city.place)
                            } label: {
                                HStack(spacing: Space.m) {
                                    Text(city.flag).font(.title2).fixedSize().frame(width: symbolWidth)
                                    layout {
                                        Text(city.name).foregroundStyle(Color.primary)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                        Text(city.country).font(.subheadline).foregroundStyle(Color.secondary)
                                    }
                                }
                            }
                        }
                    }
                } else {
                    ForEach(completer.suggestions, id: \.self) { suggestion in
                        Button { Task { await find(suggestion) } } label: { SuggestionLabel(suggestion: suggestion, symbol: "building.2.fill") }
                    }
                }
            }
            .overlay {
                if isFinding {
                    ProgressView()
                } else if !query.isEmpty, completer.hasAnswered, completer.suggestions.isEmpty {
                    ContentUnavailableView.search(text: query)
                }
            }
            .disabled(isFinding)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Any city")
            .onChange(of: query) { before, _ in
                if before.isEmpty { Journey.log(.cityTyped) }
                completer.update(query: query)
            }
            .navigationTitle("Explore a city")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { CloseButton() }
            .alert("Couldn’t find that city", isPresented: $couldNotFind) {} message: {
                Text("Check your connection, or try another spelling.")
            }
        }
        .accessibilityIdentifier("cityPicker")
    }

    /// Very large words need the whole width, so the country goes under the city.
    private var layout: AnyLayout {
        typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 1)) : AnyLayout(HStackLayout(spacing: Space.m))
    }

    private func find(_ suggestion: MKLocalSearchCompletion) async {
        Journey.log(.citySuggestionPicked)
        isFinding = true
        defer { isFinding = false }
        let place = await suggestion.asArea(isCity: true)
        guard app.router.sheet == .cityPicker else { return }   // closed while Apple was looking
        guard let place else {
            Journey.log(.cityNotFound)
            return couldNotFind = true
        }
        explore(place)
    }

    private func explore(_ place: Place) {
        app.explore(place)
        dismiss()
    }
}

/// A row that is always in a button.
struct SuggestionLabel: View {
    let suggestion: MKLocalSearchCompletion
    let symbol: String
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Label {
            VStack(alignment: .leading, spacing: 1) {
                Text(suggestion.title).foregroundStyle(Color.primary)
                if !suggestion.subtitle.isEmpty {
                    Text(suggestion.subtitle).font(.subheadline).foregroundStyle(Color.secondary)
                        .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                }
            }
        } icon: {
            Image(systemName: symbol).foregroundStyle(Color.secondary)
        }
        .labelStyle(.row)
        .fadesWhenDisabled()
    }
}

extension MKLocalSearchCompletion {
    /// Asks Apple (free) what this suggestion is. Returns it when it's a city or region, which the
    /// map can move to, and nil when it's a business, a sight or a street. Say `isCity` when the
    /// suggestion can't be anything else.
    func asArea(isCity: Bool = false) async -> Place? {
        let request = MKLocalSearch.Request(completion: self)
        guard let item = try? await MKLocalSearch(request: request).start().mapItems.first, let name = item.name else { return nil }
        let address = item.addressRepresentations
        guard isCity || (item.pointOfInterestCategory == nil && Self.isArea(name, title: title, address)) else { return nil }
        return Place(id: "area-\(name)", name: name, coordinate: item.location.coordinate,
                     types: ["locality"], address: address?.cityWithContext ?? title)
    }

    /// "Paris" and "Paris, France" are the city. "Paris Street" isn't.
    private static func isArea(_ name: String, title: String, _ address: MKAddressRepresentations?) -> Bool {
        guard let city = address?.cityName else { return name == address?.regionName }
        return name == city || name == address?.regionName || title == city || title.hasPrefix("\(city),")
    }
}

/// A few places people love to visit, so exploring works before typing anything.
nonisolated struct City: Identifiable, Sendable {
    let name: String
    let country: String
    let flag: String
    let latitude: Double
    let longitude: Double

    var id: String { name }

    var place: Place {
        Place(id: "area-\(name)", name: name,
              coordinate: CLLocationCoordinate2D(latitude: latitude, longitude: longitude),
              types: ["locality"], address: "\(name), \(country)")
    }

    static let popular: [City] = [
        City(name: "Paris", country: "France", flag: "🇫🇷", latitude: 48.8584, longitude: 2.3376),
        City(name: "Rome", country: "Italy", flag: "🇮🇹", latitude: 41.8986, longitude: 12.4769),
        City(name: "Tokyo", country: "Japan", flag: "🇯🇵", latitude: 35.6895, longitude: 139.7004),
        City(name: "New York", country: "United States", flag: "🇺🇸", latitude: 40.7580, longitude: -73.9855),
        City(name: "London", country: "United Kingdom", flag: "🇬🇧", latitude: 51.5080, longitude: -0.1281),
        City(name: "Barcelona", country: "Spain", flag: "🇪🇸", latitude: 41.3874, longitude: 2.1686),
        City(name: "Istanbul", country: "Türkiye", flag: "🇹🇷", latitude: 41.0086, longitude: 28.9802),
        City(name: "Lisbon", country: "Portugal", flag: "🇵🇹", latitude: 38.7139, longitude: -9.1394),
        City(name: "Mexico City", country: "Mexico", flag: "🇲🇽", latitude: 19.4326, longitude: -99.1332),
        City(name: "Kyoto", country: "Japan", flag: "🇯🇵", latitude: 35.0037, longitude: 135.7788),
        City(name: "Cairo", country: "Egypt", flag: "🇪🇬", latitude: 30.0478, longitude: 31.2336),
        City(name: "Sydney", country: "Australia", flag: "🇦🇺", latitude: -33.8610, longitude: 151.2108),
    ]
}
