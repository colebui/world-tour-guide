import CoreLocation
import Foundation
import Testing
@testable import WorldGuide

extension OneAtATime {
    /// Where the parts meet: what one tap sets off in the rest of the app.
    @MainActor
    struct AppModelTests {
        private let fiveDays = (1...5).map { "2026-11-0\($0)" }

        @Test func freeDaysAreOnlyGoneWhenTodayIsNotOneOfThem() {
            #expect(TestApp(usedDays: fiveDays).app.account.needsPlus)
            let lastDay = TestApp(usedDays: Array(fiveDays.prefix(4)) + [AccountModel.today]).app.account
            #expect(!lastDay.needsPlus && lastDay.isTodayOpen && lastDay.freeDaysLeft == 0)
            let fresh = TestApp(usedDays: ["2026-11-01"]).app.account
            #expect(!fresh.needsPlus && !fresh.isTodayOpen && fresh.freeDaysLeft == 4)
        }

        @Test func startingAFreeDayIsSaid() {
            let app = TestApp(usedDays: ["2026-11-01"]).app, today = AccountModel.today
            app.account.update(usedDays: ["2026-11-01", today], isFromServer: true)
            #expect(app.toasts.current == nil && app.account.isTodayOpen, "it began before, perhaps on another phone")
            app.account.update(usedDays: ["2026-11-01"], isFromServer: true)
            #expect(app.toasts.current == nil, "the server gave it back")
            app.account.update(usedDays: ["2026-11-01", today], isFromServer: true)
            #expect(app.toasts.current?.title == "Free day 2 of 5 has started")
            app.toasts.hide()
            app.account.update(usedDays: ["2026-11-01", today], isFromServer: true)
            #expect(app.toasts.current == nil, "once is enough")
        }

        @Test func theServerHearsOnceWhichAppleAccountTheAppCameWith() async {
            let account = TestApp().app.account
            var told = 0
            account.onUnknownPerson = { told += 1 }
            await account.introduce("ana", person: "known")?.value
            #expect(told == 0, "it knows who that is")
            await account.introduce("ana", person: nil)?.value
            #expect(told == 0, "it knew, so the account was deleted, and this would bring it back")
            for _ in 0..<3 { await account.introduce("guest", person: nil)?.value }   // the server can't tell, whatever changes
            #expect(told == 1)
            await account.introduce("new guest", person: nil)?.value
            #expect(told == 2, "signing out makes a new account of the same person")
        }

        @Test func thePlannerOpensUnlessItNeedsPlus() {
            let app = TestApp().app
            app.openPlanner(prompt: "Plan my day")
            #expect(app.router.isPlanning && app.router.sheet == nil)
            let used = TestApp(usedDays: fiveDays).app
            used.openPlanner()
            #expect(!used.router.isPlanning && used.router.sheet == .paywall)
        }

        @Test func listeningLoadsTheGuideAndRemembersThePlace() async {
            let test = TestApp()
            test.guides.error = URLError(.notConnectedToInternet)
            test.app.listen(to: makePlace("Tower"))
            #expect(test.app.player.status == .loading && test.app.recents.places.map(\.name) == ["Tower"])
            #expect(await eventually { test.app.toasts.current?.title == GuideFailure.offline.title })
            #expect(test.app.player.guide == nil, "nothing to play, so the bar goes away")
        }

        @Test func aRefusedGuideBringsThePaywallUpAndNothingElse() async {
            let test = TestApp(usedDays: fiveDays)
            test.guides.error = ContentService.ContentError.freeLimitReached
            test.app.listen(to: makePlace("Tower"))
            #expect(await eventually { test.app.player.guide == nil })
            #expect(test.app.router.sheet == .paywall && test.app.toasts.current == nil)
        }

        @Test func thePlanUsesWhatThePersonSavedFirst() async {
            let test = TestApp()
            test.places.places = [makePlace("Popular", rating: 4.8, count: 9_000), makePlace("Saved")]
            test.app.saved.createList(name: "Trip", places: [makePlace("Saved"), makePlace("Elsewhere", latitude: 48.85, longitude: 2.33)])
            test.app.map.show([makePlace("On the map")], named: "Trip")
            test.app.openPlanner(places: [makePlace("Asked for")])
            test.app.askPlanner("Plan a day around these")
            #expect(await eventually { !test.planner.trips.isEmpty })
            let trip = test.planner.trips[0]
            #expect(trip.places.map(\.name) == ["Asked for", "Saved", "Popular", "On the map"], "and nothing from another city")
            #expect(trip.savedIDs == ["asked for", "saved"] && trip.city == "Lisbon, Portugal")
        }

        @Test func aCityPickedInSearchOpensWhereItShows() {
            let app = TestApp().app, paris = City.popular[0].place
            app.router.tab = .search
            app.explore(paris)
            #expect(app.router.tab == .discover, "Search's front page has nothing about a city")
            app.router.tab = .search
            app.router.push(.interest(.food))
            app.explore(paris)
            #expect(app.router.tab == .search && app.router.searchPath == [.interest(.food)], "that page has")
        }

        @Test func theHeartSaysWhatHappened() {
            let app = TestApp().app
            app.toggleFavorite(makePlace("Tower"))
            #expect(app.toasts.current?.title == "Added to Favorites")
            app.toasts.current?.action?()
            #expect(app.router.sheet == .saveTo(makePlace("Tower")))
            app.toggleFavorite(makePlace("Tower"))
            #expect(app.toasts.current?.title == "Removed from Favorites" && app.saved.favorites.isEmpty)
            for index in 0..<SavedStore.itemLimit { app.saved.toggleFavorite(makePlace("P\(index)")) }
            app.toggleFavorite(makePlace("One more"))
            #expect(app.toasts.current?.title == "Favorites is full")
        }

        @Test func leavingClearsWhatThisPhoneKnows() async {
            let test = TestApp(), app = test.app
            test.guides.events = [.complete(FakeGuides.content(photos: ["https://a.example/1.jpg"]))]
            app.guides.load(makePlace("Tower"))
            #expect(await eventually { app.guides.photoURL(for: makePlace("Tower")) != nil })
            app.recents.add(makePlace("Tower"))
            app.router.open(makePlace("Tower"))
            app.map.show([makePlace("Museum")], named: "Trip")
            app.askPlanner("Plan my day")
            await app.tokens.refresh()
            #expect(app.tokens.balance != nil)
            app.account.onSignedOut?()
            #expect(app.guides.photoURL(for: makePlace("Tower")) == nil)
            #expect(app.recents.places.isEmpty && app.router.mapPath.isEmpty)
            #expect(app.map.shownList == nil && app.planner.messages.isEmpty && app.tokens.balance == nil)
        }
    }
}
