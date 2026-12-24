import SwiftUI

extension View {
    /// Connects Walk mode to the rest of the app: it learns which places are saved, and its alerts
    /// open the right page.
    func connectsWalkMode() -> some View { modifier(WalkConnection()) }
}

private struct WalkConnection: ViewModifier {
    @Environment(AppModel.self) private var app
    private let walk = WalkMode.shared

    func body(content: Content) -> some View {
        content
            // Not at launch, when the lists are still empty: Walk mode has its own copy until they load.
            .onChange(of: app.saved.lists, initial: DemoMode.isOn) { old, lists in
                walk.savedPlacesChanged(WalkSavedPlace.all(in: app.saved.allPlaces),
                                        justNow: old == lists ? [] : WalkSavedPlace.changedNow(in: lists),
                                        here: app.here.lastExact.map(WalkEngine.Fix.init))
            }
            .onChange(of: app.recents.places.first?.id) { _, opened in
                if let opened { walk.guideOpened(placeID: opened) } else { walk.forgetOpenedGuides() }
            }
            .onAppear {
                walk.onAlert = { [guides = app.guides] record in
                    guides.prefetch([Place(id: record.placeID, name: record.name, coordinate: record.point.coordinate, types: record.types)])
                }
            }
            .onChange(of: walk.openRequest, initial: true) { _, request in
                guard let request else { return }
                walk.openRequest = nil
                app.router.open(placeID: request.placeID, name: request.name, coordinate: request.point.coordinate,
                                types: request.types, action: request.wantsDirections ? .directions(.walk) : nil)
            }
            .onChange(of: walk.shouldShowScreen, initial: true) { _, shouldShow in
                guard shouldShow else { return }
                walk.shouldShowScreen = false
                app.router.sheet = .nearbyAlerts
            }
    }
}

extension WalkSavedPlace {
    /// One entry per place. A place on several lists counts as a favorite first, then as part of a
    /// list where it isn't ticked off yet.
    static func all(in saved: [SavedPlace]) -> [WalkSavedPlace] {
        var order: [String] = []
        var best: [String: SavedPlace] = [:]
        func rank(_ s: SavedPlace) -> Int { s.isDone ? 0 : s.isFavorite ? 2 : 1 }
        for item in saved where item.place.isLocated {
            guard let known = best[item.place.id] else {
                order.append(item.place.id)
                best[item.place.id] = item
                continue
            }
            if rank(item) > rank(known) { best[item.place.id] = item }
        }
        return order.compactMap { best[$0] }.map {
            WalkSavedPlace(placeID: $0.place.id, name: $0.place.name, point: GeoPoint($0.place.coordinate),
                           types: $0.place.types, listName: $0.isFavorite ? nil : $0.listName, isDone: $0.isDone)
        }
    }

    /// The places in lists the person changed within the last minute. On a new phone all lists arrive at once, but
    /// they were changed long ago.
    static func changedNow(in lists: [PlaceList]) -> Set<String> {
        Set(lists.filter { $0.lastModified.timeIntervalSinceNow > -60 }.flatMap { $0.items.map(\.id) })
    }
}
