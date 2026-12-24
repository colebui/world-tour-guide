import SwiftUI
import Testing
import UIKit
@testable import WorldGuide

/// TEMP, for one run: how long drawing takes, and which part of a page takes it.
@MainActor @Suite(.serialized)
struct DrawingTests {
    private func window(_ view: some View) -> UIWindow {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: view)
        window.isHidden = false
        return window
    }

    private func draw(_ name: String, _ view: () -> some View) {
        var times: [Int] = []
        for _ in 0..<8 {
            let start = ContinuousClock.now
            let window = window(view())
            window.layoutIfNeeded()
            CATransaction.flush()
            times.append(Int((ContinuousClock.now - start) / .milliseconds(1)))
            window.isHidden = true
            window.rootViewController = nil
        }
        print("DRAWTEST \(name): \(times.map(String.init).joined(separator: " "))")
    }

    @Test func aGuideOpensInTheApp() async throws {
        let app = AppModel.demo()
        let window = window(RootView().environment(app))
        defer { window.isHidden = true }
        try await Task.sleep(for: .seconds(4))
        app.router.tab = .discover
        try await Task.sleep(for: .seconds(4))
        let places = Array(DemoData.places.prefix(8))
        for place in places { app.guides.load(place) }
        try await Task.sleep(for: .seconds(1))
        for zooms in [true, false] {
            var times: [Int] = []
            for place in places {
                let before = Perf.timings.count
                app.router.open(place, source: zooms ? "sightseeing/\(place.id)" : nil)
                #expect(await eventually { Perf.timings.dropFirst(before).contains { $0.action == "tap_to_guide" } })
                times.append(Perf.timings.last { $0.action == "tap_to_guide" }?.ms ?? -1)
                try await Task.sleep(for: .seconds(1.5))
                app.router.discoverPath = []
                try await Task.sleep(for: .seconds(1.5))
            }
            print("DRAWTEST tap to guide, zooms \(zooms): \(times.map(String.init).joined(separator: " "))")
        }
    }

    @Test func partsOfThePage() async {
        let app = AppModel.demo(), place = DemoData.carmo
        app.guides.load(place)
        let guide = app.guides.guide(for: place)
        #expect(await eventually { guide.phase == .ready && !guide.isArriving })
        let long = guide.text?.history ?? ""

        draw("nothing") { Color.red }
        draw("the whole page") { NavigationStack { PlacePage(place: place) }.environment(app) }
        draw("the page without its navigation bar") { PlacePage(place: place).environment(app) }
        draw("the photos") { PlaceHero(guide: guide, height: 400) }
        draw("the guide's text") { ScrollView { GuideText(guide: guide).padding() }.environment(app) }
        draw("six texts") { VStack { ForEach(0..<6, id: \.self) { _ in Text(long) } } }
        draw("six texts to select") { VStack { ForEach(0..<6, id: \.self) { _ in Text(long).textSelection(.enabled) } } }
        draw("six texts with More") { VStack { ForEach(0..<6, id: \.self) { _ in ExpandableText(long) } } }
        draw("the Listen button") { ListenButton(place: place).environment(app) }
        draw("three tiles") { ActionTiles { ForEach(0..<3, id: \.self) { _ in ActionTile(title: "Share", symbol: "square.and.arrow.up") } } }
    }

    @Test func screens() async {
        let app = AppModel.demo()
        draw("map") { NavigationStack { MapScreen() }.environment(app) }
        draw("discover") { NavigationStack { DiscoverView() }.environment(app) }
        draw("saved") { NavigationStack { SavedView() }.environment(app) }
        draw("search") { NavigationStack { SearchView() }.environment(app) }
        draw("settings") { SettingsView().environment(app) }
        draw("player") { PlayerView().environment(app) }
        draw("the whole app") { RootView().environment(app) }
    }
}
