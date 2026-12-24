import CoreLocation
import SwiftUI
import UIKit

/// Starts Walk mode with the app. iOS can launch the app in the background to carry on with a walk,
/// without ever showing a window, and it expects the location session to be back before launching ends.
final class WalkLaunch: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        WalkMode.shared.appDidLaunch()
        return true
    }
}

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
            .onChange(of: app.saved.lists, initial: DemoMode.isOn) {
                walk.savedPlacesChanged(WalkSavedPlace.all(in: app.saved.allPlaces))
            }
            .onChange(of: app.recents.places.first?.id) { _, opened in
                if let opened { walk.guideOpened(placeID: opened) }
            }
            .onChange(of: walk.openRequest, initial: true) { _, request in
                guard let request else { return }
                walk.openRequest = nil
                Task { await open(request) }
            }
    }

    private func open(_ request: WalkMode.OpenRequest) async {
        let action: PlaceAction? = request.wantsDirections ? .directions(.walk) : nil
        if let id = request.placeID {
            app.router.open(placeID: id, name: request.name, coordinate: request.point.coordinate, types: request.types, action: action)
            return
        }
        // A trending place that isn't matched to Google yet: find it by name, right where it was seen.
        let found = try? await app.places.search(request.name).min { distance($0, request) < distance($1, request) }
        if let found, distance(found, request) < 300 {
            app.router.open(found, action: action, in: .map)
        } else {
            app.router.showMap()
            app.map.move(to: request.point.coordinate, meters: 400)
        }
    }

    private func distance(_ place: Place, _ request: WalkMode.OpenRequest) -> Double {
        GeoPoint(place.coordinate).distance(to: request.point)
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
}
