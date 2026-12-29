import MapKit
import SwiftUI

/// Shown while a route is on the map: how long it takes, other ways to go, and a hand-off to Apple
/// Maps for turn-by-turn directions.
struct RouteCard: View {
    let route: MapModel.ActiveRoute
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            HStack(alignment: .firstTextBaseline, spacing: Space.s) {
                Text(route.option.time)
                    .font(.brand(.title))
                    .contentTransition(.numericText())
                Text(route.option.detail).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                Spacer(minLength: 0)
            }
            .accessibilityElement(children: .combine)
            Label("To \(route.place.name)", systemImage: "mappin.and.ellipse")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .lineLimit(1)

            if route.options.count > 1 {
                let picker = Picker("How to go", selection: mode) {
                    ForEach(route.options) { Text($0.mode.label).tag($0.mode) }
                }
                // iOS never enlarges the words of a segmented control, but those of a menu it does.
                if typeSize.isAccessibilitySize {
                    picker.pickerStyle(.menu).padding(.leading, -12)   // its own padding, or its words start further in than the rest
                } else {
                    picker.pickerStyle(.segmented)
                }
            }

            ActionRow {
                Button { app.map.openInAppleMaps(route.place, mode: route.option.mode) } label: {
                    Label("Open in Maps", systemImage: "arrow.up.right").fillsButton()
                }
                .mainButton()
                .accessibilityHint("Turn-by-turn directions in Apple Maps")
            } others: {
                Button { app.router.open(route.place) } label: {
                    Text("Guide").lineLimit(1).fixedSize().frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                Button(role: .destructive) {
                    Journey.log(.routeEnded)
                    withAnimation(.appMedium) { app.map.endRoute() }
                } label: {
                    Text("End").lineLimit(1).fixedSize().frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .accessibilityLabel("End route")
            }
            .buttonBorderShape(.capsule)
            .controlSize(.large)
            .font(.subheadline.weight(.semibold))
        }
        .padding(Space.l)
        .glassEffect(.regular, in: .rect(cornerRadius: Radius.sheet))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("routeCard")
    }

    private var mode: Binding<TransportMode> {
        Binding {
            route.option.mode
        } set: { mode in
            guard let option = route.options.first(where: { $0.mode == mode }) else { return }
            Journey.log(.routeChanged, mode)
            withAnimation(.appMedium) { app.map.switchRoute(to: option) }
        }
    }
}

/// Picks how to get somewhere. Every way is worked out at once, so choosing is instant.
struct DirectionsSheet: View {
    let place: Place
    let preferred: TransportMode
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var options: [TransportMode: TravelOption] = [:]
    @State private var finished: Set<TransportMode> = []
    /// Why a way has no time.
    @State private var reasons: [TransportMode: String] = [:]
    /// Where the times are from.
    @State private var start: GeoPoint?
    @State private var corrections = 0

    var body: some View {
        NavigationStack {
            List {
                if here == nil, !app.here.isAllowed {
                    Section {
                        Text("Turn on location to see times from where you are.")
                        if app.here.isDenied {
                            Button("Open Settings") {
                                Journey.log(.routeLocationTapped)
                                openURL(.appSettings)
                            }
                        } else if !app.here.isAllowed {
                            Button("Continue") {
                                Journey.log(.routeLocationTapped)
                                app.here.requestPermission()
                            }
                        }
                    }
                } else {
                    Section { ForEach(TransportMode.allCases, content: row) }
                }
                Section {
                    Button {
                        app.map.openInAppleMaps(place, mode: preferred)
                        dismiss()
                    } label: { Label("Open in Maps", systemImage: "arrow.up.right").labelStyle(.row) }
                }
            }
            .navigationTitle("Directions")
            .subtitle(place.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { CloseButton() }
        }
        .halfSheet()
        .onChange(of: here, initial: true) { _, here in begin(from: here) }
        .task(id: start) { [start] in await load(from: start) }
        .accessibilityIdentifier("directionsSheet")
    }

    private var here: GeoPoint? { app.here.coordinate.map(GeoPoint.init) }

    /// Right after the app opens, the first position can be from a while ago. When a better one comes in,
    /// the times are worked out again. Twice at most, because Google charges for public transport.
    private func begin(from here: GeoPoint?) {
        guard let here else { return }
        if let start {
            guard start.distance(to: here) > 100, corrections < 2 else { return }
            corrections += 1
            (options, finished, reasons) = ([:], [], [:])   // those are from somewhere else
        }
        start = here
    }

    private func row(_ mode: TransportMode) -> some View {
        // Very large words need the whole width, so the time goes under them.
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(spacing: Space.m))
        return Button { choose(mode) } label: {
            HStack(spacing: Space.m) {
                RowSymbol(name: mode.symbol)
                    .font(.headline)
                    .foregroundStyle(Color.brand)
                    .fadesWhenDisabled()
                layout {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(mode.label).foregroundStyle(Color.primary).fadesWhenDisabled()
                        if let option = options[mode] {
                            Text(option.detail).font(.subheadline).foregroundStyle(Color.secondary)
                                .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                        } else if finished.contains(mode) {
                            Text(reasons[mode] ?? "Not available").font(.subheadline).foregroundStyle(Color.secondary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if let option = options[mode] {
                        Text(option.time).font(.headline).monospacedDigit().foregroundStyle(Color.primary)
                    } else if !finished.contains(mode) {
                        ProgressView()
                    }
                }
            }
            .frame(minHeight: 44)
        }
        .disabled(options[mode] == nil)
    }

    private func load(from start: GeoPoint?) async {
        guard let from = start?.coordinate else { return }
        let source = app.directions
        await withTaskGroup(of: (TransportMode, TravelOption?, String?).self) { group in
            for mode in TransportMode.allCases {
                group.addTask {
                    do { return (mode, try await source.route(from: from, to: place.coordinate, mode: mode), nil) }
                    catch BackendFailure.limited(let limit) { return (mode, nil, limit.message) }
                    catch DirectionsService.DirectionsError.noRoute where mode == .transit { return (mode, nil, "No bus or train for this trip") }
                    catch { return (mode, nil, nil) }
                }
            }
            for await (mode, option, reason) in group {
                guard start == self.start else { return }   // these times are from somewhere else
                withAnimation(.appMedium) {
                    options[mode] = option
                    reasons[mode] = reason
                    finished.insert(mode)
                }
            }
        }
    }

    private func choose(_ mode: TransportMode) {
        guard let option = options[mode] else { return }
        Journey.log(.routePicked, mode)
        app.router.showMap()   // which also closes this sheet
        app.map.startRoute(to: place, using: option, others: TransportMode.allCases.compactMap { options[$0] })
    }
}
