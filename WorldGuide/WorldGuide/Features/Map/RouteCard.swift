import MapKit
import SwiftUI

/// Shown while a route is on the map: how long it takes, other ways to go, and a hand-off to Apple
/// Maps for turn-by-turn directions.
struct RouteCard: View {
    let route: MapModel.ActiveRoute
    @Environment(AppModel.self) private var app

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
                Picker("How to go", selection: mode) {
                    ForEach(route.options) { option in
                        Label(option.mode.label, systemImage: option.mode.symbol).tag(option.mode)
                    }
                }
                .pickerStyle(.segmented)
            }

            HStack(spacing: Space.s) {
                Button { app.map.openInAppleMaps(route.place, mode: route.option.mode) } label: {
                    Label("Start", systemImage: "arrow.up.right").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .accessibilityHint("Opens turn-by-turn directions in Apple Maps")
                Button { app.router.open(route.place) } label: { Text("Guide").frame(maxWidth: .infinity) }
                    .buttonStyle(.bordered)
                Button(role: .destructive) { app.map.endRoute() } label: { Text("End").frame(maxWidth: .infinity) }
                    .buttonStyle(.bordered)
            }
            .buttonBorderShape(.capsule)
            .controlSize(.large)
            .font(.subheadline.weight(.semibold))
        }
        .padding(Space.l)
        .glassEffect(.regular, in: .rect(cornerRadius: Radius.sheet))
        .accessibilityIdentifier("routeCard")
    }

    private var mode: Binding<TransportMode> {
        Binding {
            route.option.mode
        } set: { mode in
            guard let option = route.options.first(where: { $0.mode == mode }) else { return }
            withAnimation(.appMedium) { app.map.switchRoute(to: option) }
        }
    }
}

/// Picks how to get somewhere. Every way is worked out at once, so choosing is instant.
struct DirectionsSheet: View {
    let place: Place
    let preferred: TransportMode?
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var options: [TransportMode: TravelOption] = [:]
    @State private var finished: Set<TransportMode> = []

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(TransportMode.allCases) { mode in row(mode) }
                }
                Section {
                    Button {
                        app.map.openInAppleMaps(place, mode: preferred ?? .walk)
                        dismiss()
                    } label: { Label("Open in Apple Maps", systemImage: "arrow.up.right.square") }
                }
            }
            .navigationTitle("Directions")
            .navigationSubtitle(place.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { CloseButton() }
        }
        .presentationDetents([.medium])
        .task { await load() }
    }

    private func row(_ mode: TransportMode) -> some View {
        Button { choose(mode) } label: {
            HStack(spacing: Space.m) {
                Image(systemName: mode.symbol)
                    .font(.headline)
                    .foregroundStyle(Color.brand)
                    .frame(width: 30)
                VStack(alignment: .leading, spacing: 2) {
                    Text(mode.label).foregroundStyle(.primary)
                    if let option = options[mode] {
                        Text(option.detail).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                    } else if finished.contains(mode) {
                        Text("Not available").font(.subheadline).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                if let option = options[mode] {
                    Text(option.time).font(.headline).monospacedDigit().foregroundStyle(.primary)
                } else if !finished.contains(mode) {
                    ProgressView()
                }
            }
            .frame(minHeight: 44)
        }
        .disabled(options[mode] == nil)
    }

    private func load() async {
        guard let from = app.here.coordinate else {
            finished = Set(TransportMode.allCases)
            return
        }
        let service = DirectionsService()
        await withTaskGroup(of: (TransportMode, TravelOption?).self) { group in
            for mode in TransportMode.allCases {
                group.addTask { (mode, try? await service.route(from: from, to: place.coordinate, mode: mode)) }
            }
            for await (mode, option) in group {
                withAnimation(.appMedium) {
                    options[mode] = option
                    finished.insert(mode)
                }
            }
        }
    }

    private func choose(_ mode: TransportMode) {
        guard let option = options[mode] else { return }
        dismiss()
        app.router.showMap()
        app.map.startRoute(to: place, using: option, others: TransportMode.allCases.compactMap { options[$0] })
    }
}
