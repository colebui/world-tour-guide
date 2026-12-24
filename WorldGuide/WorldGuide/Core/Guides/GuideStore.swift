import Foundation
import Observation
import OSLog

/// Why a guide didn't load, in words a person can act on.
nonisolated enum GuideFailure: Error, Equatable {
    case freeDaysUsed, limited(ServerLimit), placeIsGone, notSignedIn, offline, unavailable

    var title: String {
        switch self {
        case .freeDaysUsed: "Your free days are used up"
        case .limited(.tooFast): "One moment"
        case .limited(.daily): "That's it for today"
        case .limited(.network): "It's busy on this network"
        case .limited(.budget): "No new guides right now"
        case .placeIsGone: "This place isn't available anymore"
        case .notSignedIn: "Couldn't check your account"
        case .offline: "You're offline"
        case .unavailable: "Couldn't load this guide"
        }
    }

    var message: String {
        switch self {
        case .freeDaysUsed: "World Guide Plus gives you every guide, every day."
        case .limited(.budget): "Places that already have a guide still open."
        case .limited(let limit): limit.message
        case .placeIsGone: "Google Maps no longer has it. It may have closed or moved."
        case .notSignedIn: "Check your connection and try again."
        case .offline: "Connect to the internet to open a new guide."
        case .unavailable: "Something went wrong. Try again."
        }
    }

    init(_ error: Error) {
        switch error {
        case ContentService.ContentError.freeLimitReached: self = .freeDaysUsed
        case ContentService.ContentError.limited(let limit): self = .limited(limit)
        case ContentService.ContentError.unknownPlace: self = .placeIsGone
        case ContentService.ContentError.unauthorized: self = .notSignedIn
        case let error as URLError where [.notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff].contains(error.code):
            self = .offline
        default: self = .unavailable
        }
    }
}

/// One place's guide as it arrives. Text, photos and audio come separately, so a screen shows each
/// as soon as it's there.
@Observable
final class Guide: Identifiable {
    enum Phase: Equatable {
        case idle
        /// Asked for, nothing back yet.
        case loading
        /// Text is arriving.
        case writing
        case ready
        case failed(GuideFailure)

        var failure: GuideFailure? { if case .failed(let failure) = self { failure } else { nil } }
    }

    let place: Place
    fileprivate(set) var phase: Phase = .idle
    fileprivate(set) var text: PartialPlaceContent?
    fileprivate(set) var photos: [PlaceContent.Photo] = []
    fileprivate(set) var audioURL: URL?
    /// More may still come. The text can be complete before its narration is.
    fileprivate(set) var isArriving = false

    init(place: Place) { self.place = place }

    nonisolated var id: String { place.id }
    var isBusy: Bool { phase == .loading || phase == .writing }
    /// There is something to listen to: the narration, or a text that isn't getting one.
    var canNarrate: Bool { audioURL != nil || (phase == .ready && !isArriving) }
}

/// Where guides come from. The app uses the backend; demo mode and tests use made-up guides.
protocol GuideSource {
    func stream(for place: Place, locality: String?) -> AsyncThrowingStream<ContentEvent, Error>
}

extension ContentService: GuideSource {}

/// Every guide opened this session, one object per place.
@Observable
final class GuideStore {
    @ObservationIgnored private var guides: [String: Guide] = [:]
    @ObservationIgnored private var tasks: [String: Task<Void, Never>] = [:]
    /// Changes when a guide starts to load. `photoURL` reads it for places that have no guide yet.
    private var loads = 0
    @ObservationIgnored private let source: any GuideSource
    /// Called when the server says the free days are used up.
    @ObservationIgnored var onPaywall: (() -> Void)?

    init(source: any GuideSource) { self.source = source }

    /// The guide for a place, loaded or not. Cheap; safe to call while drawing.
    func guide(for place: Place) -> Guide {
        if let guide = guides[place.id] { return guide }
        let guide = Guide(place: place)
        guides[place.id] = guide
        return guide
    }

    /// Loads a guide unless it's here or on its way. One that failed is asked for again.
    func load(_ place: Place) {
        let guide = guide(for: place)
        guard guide.phase == .idle || guide.phase.failure != nil else { return }
        guide.phase = .loading
        loads += 1
        Perf.mark(.placeOpened, placeID: place.id)
        tasks[place.id] = Task { await run(guide) }
    }

    /// Loads the guide of a card that has been on screen for a moment. Flicking through pins would
    /// otherwise have a guide written for every one of them.
    func preview(_ place: Place) async {
        try? await Task.sleep(for: .seconds(0.5))
        if !Task.isCancelled { load(place) }
    }

    /// Guides that were refused for used-up free days can be asked for again.
    func unlock() {
        for guide in guides.values where guide.phase == .failed(.freeDaysUsed) { guide.phase = .idle }
    }

    /// The first photo of a guide that's already loaded, for lists and cards. A view that asks while
    /// drawing draws again when there is one later.
    func photoURL(for place: Place) -> URL? {
        guard let guide = guides[place.id] else {
            _ = loads
            return nil
        }
        return guide.photos.first.flatMap { URL(string: $0.url) }
    }

    /// Forgets everything, for signing out and deleting an account.
    func clear() {
        tasks.values.forEach { $0.cancel() }
        tasks = [:]
        guides = [:]
    }

    private func run(_ guide: Guide, isSecondTry: Bool = false) async {
        guide.isArriving = true
        defer { guide.isArriving = false }
        do {
            for try await event in source.stream(for: guide.place, locality: nil) { receive(event, for: guide) }
            if !Task.isCancelled, guide.phase != .ready { guide.phase = .failed(.unavailable) }
        } catch {
            // With all of the text here, losing the narration at the end isn't worth an error.
            guard !Task.isCancelled, guide.phase != .ready else { return }
            // iOS keeps connections open, and finds out that one has died by using it. Ask again.
            if !isSecondTry, guide.phase == .loading, (error as? URLError)?.code == .networkConnectionLost {
                return await run(guide, isSecondTry: true)
            }
            let failure = GuideFailure(error)
            Logger.network.error("guide failed: \(String(describing: failure), privacy: .public)")
            guide.phase = .failed(failure)
            if failure == .freeDaysUsed { onPaywall?() }
        }
    }

    private func receive(_ event: ContentEvent, for guide: Guide) {
        switch event {
        case .photos(let photos):
            guide.photos = Self.usable(photos)
        case .partial(let text):
            if guide.phase == .loading { Perf.mark(.guideFirstText, placeID: guide.id) }
            guide.phase = .writing
            guide.text = text
        case .complete(let content):
            guide.text = PartialPlaceContent(from: content)
            guide.photos = Self.usable(content.photos ?? [])
            guide.audioURL = content.audioURL.flatMap(URL.init(string:))
            guard guide.phase != .ready else { return }
            guide.phase = .ready
            Perf.mark(.guideComplete, placeID: guide.id)
        }
    }

    private static func usable(_ photos: [PlaceContent.Photo]) -> [PlaceContent.Photo] {
        photos.filter { URL(string: $0.url)?.scheme == "https" }
    }
}
