import Foundation
import Observation
import OSLog

/// Why a guide didn't load, in words a person can act on.
nonisolated enum GuideFailure: Error, Equatable {
    case freeDaysUsed, tooFast, notSignedIn, offline, unavailable

    var title: String {
        switch self {
        case .freeDaysUsed: "Your free days are used up"
        case .tooFast: "One moment"
        case .notSignedIn: "Couldn't check your account"
        case .offline: "You're offline"
        case .unavailable: "Couldn't load this guide"
        }
    }

    var message: String {
        switch self {
        case .freeDaysUsed: "World Guide Plus gives you every guide, every day."
        case .tooFast: "You're opening guides very quickly. Try again in a few seconds."
        case .notSignedIn: "Check your connection and try again."
        case .offline: "Connect to the internet to open a new guide."
        case .unavailable: "Something went wrong on our side. Try again."
        }
    }

    init(_ error: Error) {
        switch error {
        case ContentService.ContentError.freeLimitReached: self = .freeDaysUsed
        case ContentService.ContentError.rateLimited: self = .tooFast
        case ContentService.ContentError.unauthorized: self = .notSignedIn
        case let error as URLError where [.notConnectedToInternet, .networkConnectionLost, .dataNotAllowed].contains(error.code):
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
    }

    let place: Place
    fileprivate(set) var phase: Phase = .idle
    fileprivate(set) var text: PartialPlaceContent?
    fileprivate(set) var photos: [PlaceContent.Photo] = []
    fileprivate(set) var audioURL: URL?

    init(place: Place) { self.place = place }

    nonisolated var id: String { place.id }
    var isBusy: Bool { phase == .loading || phase == .writing }
    /// There is something to listen to: the finished narration, or a finished text to read aloud.
    var canNarrate: Bool { audioURL != nil || phase == .ready }
}

/// Where guides come from. The app uses the backend; demo mode and tests use made-up guides.
protocol GuideSource {
    func stream(for place: Place, locality: String?) -> AsyncThrowingStream<ContentEvent, Error>
}

extension ContentService: GuideSource {}

/// Every guide opened this session, one object per place. "Make World Guide 10x faster" owns this
/// file: keeping guides on the phone and fetching ahead happen behind the same few calls.
@Observable
final class GuideStore {
    @ObservationIgnored private var guides: [String: Guide] = [:]
    @ObservationIgnored private var tasks: [String: Task<Void, Never>] = [:]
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

    /// Starts loading a guide unless it's already loaded or on its way.
    func load(_ place: Place) {
        let guide = guide(for: place)
        guard guide.phase == .idle else { return }
        guide.phase = .loading
        Perf.mark(.placeOpened, placeID: place.id)
        tasks[place.id] = Task {
            await run(guide)
            tasks[place.id] = nil
        }
    }

    func retry(_ place: Place) {
        tasks[place.id]?.cancel()
        guide(for: place).phase = .idle
        load(place)
    }

    /// The first photo of a guide that's already loaded, for lists and cards.
    func photoURL(for place: Place) -> URL? {
        guides[place.id]?.photos.first.flatMap { URL(string: $0.url) }
    }

    /// Forgets everything, for signing out and deleting an account.
    func clear() {
        tasks.values.forEach { $0.cancel() }
        tasks = [:]
        guides = [:]
    }

    private func run(_ guide: Guide) async {
        do {
            for try await event in source.stream(for: guide.place, locality: nil) {
                switch event {
                case .partial(let text):
                    if guide.phase == .loading { Perf.mark(.guideFirstText, placeID: guide.id) }
                    guide.phase = .writing
                    guide.text = text
                case .complete(let content):
                    let text = PartialPlaceContent(from: content)
                    guide.text = text
                    guide.photos = (content.photos ?? []).filter { URL(string: $0.url)?.scheme == "https" }
                    guide.audioURL = content.audioURL.flatMap(URL.init(string:))
                    guide.phase = .ready
                    Perf.mark(.guideComplete, placeID: guide.id)
                }
            }
            if guide.phase != .ready { guide.phase = .failed(.unavailable) }
        } catch {
            guard !Task.isCancelled else { return }
            let failure = GuideFailure(error)
            Logger.network.error("guide failed: \(String(describing: failure), privacy: .public)")
            guide.phase = .failed(failure)
            if failure == .freeDaysUsed { onPaywall?() }
        }
    }
}
