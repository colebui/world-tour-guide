import Foundation

extension Journey {
    /// Everything we take note of. The first word says where it belongs, and the server and the console write
    /// `placePhotoSwiped` as "place.photo_swiped". They know a step only by that name, so renaming one starts a new one.
    /// docs/funnels.md says what each one means.
    enum Step: String, CaseIterable {
        case appOpened, appLeft
        case screenClosed
        case tabTapped

        case setupStarted, setupLocationContinued, setupLocationAnswered, setupInterestsContinued, setupFinished
        case interestsOpened, interestsAdded, interestsRemoved
        case trialDayStarted, trialUsedUp

        case mapPlacesShown, mapPlacesFailed, mapNothingHere, mapRetried, mapAreaSearched
        case mapMoved, mapPinTapped, mapCardClosed, mapFilterOn, mapFilterOff, mapHotTapped, mapListClosed, mapLookChanged
        case mapLocated, mapSettingsOpened
        case cityOpened, cityTyped, cityPopularPicked, citySuggestionPicked, cityNotFound, cityHomeTapped

        case placeOpened, placeGuideShown, placeGuideFailed, placeRetried, placeReadToEnd
        case placeMoreTapped, placePhotoSwiped, placeShared, placeMapTapped, placeLookedAround, placeHeatExplained
        case placeEventsSearched, placeEventsAnswered, placeEventsExpanded
        case sourceOpened

        case listenTapped, listenAutoplayed, listenHeard, listenReached, listenFinished, listenFailed, listenNoVoice
        case listenPaused, listenResumed, listenStopped, listenSkippedBack, listenSkippedForward, listenScrubbed
        case listenSpeedChanged, listenPlayerOpened, listenAirplayTapped

        case favoriteAdded, favoriteRemoved, favoriteFull
        case listPickerOpened, listNewTapped, listCreated, listOpened, listPlaceAdded, listPlaceRemoved
        case listVisited, listUnvisited, listPlacesMoved, listMoved, listRenamed, listDeleted
        case listMapTapped, listPlanTapped, listFindPlacesTapped
        case recentRemoved, recentCleared

        case searchTyped, searchSubmitted, searchSuggestionPicked, searchFound, searchNothingFound, searchFailed
        case searchRetried, searchCityPicked

        case discoverInterestOpened, discoverHotOpened, discoverEventsOpened, discoverNewsOpened
        case discoverRefreshed, discoverRetried, discoverMoreTapped, discoverMapTapped, discoverHomeTapped
        case eventOpened, eventKindPicked, eventCalendarTapped, eventCalendarSaved, eventShared

        case routeAsked, routePicked, routeChanged, routeMapsOpened, routeEnded, routeLocationTapped

        case planOpened, planStarterPicked, planTyped, planAsked, planAnswered, planFailed, planRetried
        case planStopped, planRestarted, planSaved, planShared

        case walkOpened, walkOn, walkRefused, walkOff, walkEnded, walkPaused, walkResumed, walkSettingsOpened
        case walkSourceOn, walkSourceOff, walkKindsOpened, walkKindOn, walkKindOff
        case walkDistanceChanged, walkFrequencyChanged, walkOnlyWalkingOn, walkOnlyWalkingOff
        case walkQuietOn, walkQuietOff, walkQuietTimeChanged, walkAutoOffChanged
        case walkAlerted, walkAlertTapped, walkAlertsOpened, walkAlertReopened, walkAlertsCleared
        case walkMuted, walkMutedOpened, walkUnmuted, walkExampleSent, walkExampleTapped

        case accountAppleTapped, accountAppleCancelled
        case accountEmailOpened, accountKindPicked, accountTyped, accountEmailSubmitted, accountPasswordForgotten
        case accountSignedUp, accountSignedIn, accountFailed, accountSignedOut
        case accountDeleteOpened, accountDeleteConfirmed, accountDeleteFailed

        case settingsOpened, settingsAutoplayOn, settingsAutoplayOff, settingsStepsOn
        case legalOpened
        case tokensOpened, tokensRetried
        case tokensPackTapped, tokensPackCancelled, tokensPackFailed, tokensPackBought

        case plusShown, plusNotOpen, plusPricesShown, plusPricesFailed, plusRetried, plusPlanPicked
        case plusSubscribeTapped, plusCancelled, plusFailed, plusSubscribed, plusRestoreTapped, plusRestored, plusManageTapped

        /// "place.photo_swiped" for `placePhotoSwiped`.
        var name: String { rawValue.inSnakeCase.split(separator: "_", maxSplits: 1).joined(separator: ".") }
    }

    /// What a step was about, where none of the app's own lists has a word for it.
    enum Detail: String, CaseIterable {
        /// Where a place was opened from.
        case card, hot, interest, result, suggestion, recent, list, plan, event, player, route, alert
        case favorites, own
        case allowed, denied
        case walkMode, notNow
        case satellite, standard
        case apple, email, signUp, signIn
        case privacy, terms
        case plus, pro
        /// What someone did with an alert.
        case guide, directions, pause, mute
        /// What a search for events at a place came to.
        case found, nothing
        /// Why something didn't work.
        case freeDaysUsed, tooFast, daily, monthly, network, budget, placeIsGone, notSignedIn, offline, unavailable
        case notificationsOff, locationOff, locationApproximate
        /// What Walk mode tells about.
        case popular, events
    }

    enum Screen: String, CaseIterable {
        case setupWelcome, setupLocation, setupInterests, setupWalk
        case map, discover, saved, search
        case place, list, interest, planner, hotPlaces, events
        case settings, player, plus, tokens, listPicker, directions, cityPicker, walkMode, event
    }
}

nonisolated extension String {
    /// "hot_places" for "hotPlaces".
    var inSnakeCase: String { reduce(into: "") { $0 += $1.isUppercase ? "_" + $1.lowercased() : String($1) } }
}

// MARK: - Words for what the app has already

extension AppTab {
    var screen: Journey.Screen {
        switch self {
        case .map: .map
        case .discover: .discover
        case .saved: .saved
        case .search: .search
        }
    }
}

extension Route {
    var screen: Journey.Screen {
        switch self {
        case .place: .place
        case .list: .list
        case .interest: .interest
        case .planner: .planner
        case .hotPlaces: .hotPlaces
        case .events: .events
        }
    }

    /// Takes note that it opens. The router does that for places, because it knows where they were opened from.
    func logOpening() {
        switch self {
        case .place: break
        case .list(let id): Journey.log(.listOpened, id == PlaceList.favoritesID ? .favorites : .own)
        case .interest(let interest): Journey.log(.discoverInterestOpened, interest)
        case .planner: Journey.log(.planOpened)
        case .hotPlaces: Journey.log(.discoverHotOpened)
        case .events: Journey.log(.discoverEventsOpened)
        }
    }
}

extension AppSheet {
    var screen: Journey.Screen {
        switch self {
        case .settings: .settings
        case .player: .player
        case .paywall: .plus
        case .tokens: .tokens
        case .saveTo: .listPicker
        case .directions: .directions
        case .cityPicker: .cityPicker
        case .nearbyAlerts: .walkMode
        case .event: .event
        }
    }

    var opening: Journey.Step {
        switch self {
        case .settings: .settingsOpened
        case .player: .listenPlayerOpened
        case .paywall: .plusShown
        case .tokens: .tokensOpened
        case .saveTo: .listPickerOpened
        case .directions: .routeAsked
        case .cityPicker: .cityOpened
        case .nearbyAlerts: .walkOpened
        case .event: .eventOpened
        }
    }
}

nonisolated extension Plan {
    /// Nobody buys "no plan".
    var detail: Journey.Detail { self == .pro ? .pro : .plus }
}

nonisolated extension ServerLimit {
    var detail: Journey.Detail {
        switch self {
        case .tooFast: .tooFast
        case .daily: .daily
        case .monthly: .monthly
        case .network: .network
        case .budget: .budget
        }
    }
}

nonisolated extension GuideFailure {
    var detail: Journey.Detail {
        switch self {
        case .freeDaysUsed: .freeDaysUsed
        case .limited(let limit): limit.detail
        case .placeIsGone: .placeIsGone
        case .notSignedIn: .notSignedIn
        case .offline: .offline
        case .unavailable: .unavailable
        }
    }
}

nonisolated extension PlannerFailure {
    var detail: Journey.Detail {
        switch self {
        case .needsPlus: .freeDaysUsed
        case .limited(let limit): limit.detail
        case .notSignedIn: .notSignedIn
        case .offline: .offline
        case .unavailable: .unavailable
        }
    }
}

extension WalkMode.Problem {
    var detail: Journey.Detail {
        switch self {
        case .notificationsOff: .notificationsOff
        case .locationOff: .locationOff
        case .locationApproximate: .locationApproximate
        }
    }
}

extension WalkNotifier.Action {
    var detail: Journey.Detail {
        switch self {
        case .directions: .directions
        case .pause: .pause
        case .mute: .mute
        }
    }
}
