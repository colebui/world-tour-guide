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
        case .limited(.daily): "That’s it for today"
        case .limited(.monthly): "Not enough tokens left"
        case .limited(.network): "It’s busy on this network"
        case .limited(.budget): "No new guides right now"
        case .placeIsGone: "This place isn’t available anymore"
        case .notSignedIn: "Couldn’t check your account"
        case .offline: "You’re offline"
        case .unavailable: "Couldn’t load this guide"
        }
    }

    var message: String {
        switch self {
        case .freeDaysUsed: "World Guide Plus opens guides on any day you like."
        case .limited(.monthly), .limited(.budget): "Places that already have a guide still open."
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
    /// Can hold just the summary while the phase is idle: that much came ahead of the tap.
    fileprivate(set) var text: PartialPlaceContent?
    fileprivate(set) var photos: [PlaceContent.Photo] = []
    /// The first sentences, to be heard while the whole narration loads, or is still being made.
    fileprivate(set) var opening: Opening?
    /// The same with more of the narration, for as long as the whole one is still being made.
    fileprivate(set) var longerOpening: Opening?
    fileprivate(set) var audioURL: URL?
    /// More may still come. The text can be complete before its narration is.
    fileprivate(set) var isArriving = false

    /// The whole guide, the way it's kept on the phone.
    @ObservationIgnored fileprivate var item: GuideShelf.Item?
    /// Someone wanted this guide, and didn't just look at its card.
    @ObservationIgnored fileprivate var isOpened = false

    init(place: Place) { self.place = place }

    nonisolated var id: String { place.id }
    var isBusy: Bool { phase == .loading || phase == .writing }
    /// There is something to listen to: the narration, or a text that isn't getting one.
    var canNarrate: Bool { opening != nil || audioURL != nil || (phase == .ready && !isArriving) }
    /// Opening it takes no server.
    var isOnPhone: Bool { item?.isOpen ?? false }

    /// Fills in a whole guide.
    fileprivate func show(_ item: GuideShelf.Item) {
        let content = item.content
        self.item = item
        if item.openUntil == nil { isOpened = true }   // before this launch, perhaps
        text = PartialPlaceContent(from: content)
        photos = Self.usable(content.photos ?? [])
        audioURL = content.audioURL.flatMap(URL.init(string:))
        opening = content.opening
        phase = .ready
    }

    /// Fills in only what a card shows. The rest comes when the guide is opened.
    fileprivate func showPreview(summary: String, photo: PlaceContent.Photo?) {
        item = nil
        text = summary.isEmpty ? nil : PartialPlaceContent(summary: summary)
        photos = Self.usable(photo.map { [$0] } ?? [])
        audioURL = nil
        opening = nil
        phase = .idle
    }

    fileprivate static func usable(_ photos: [PlaceContent.Photo]) -> [PlaceContent.Photo] {
        photos.filter { URL(string: $0.url)?.scheme == "https" }
    }
}

/// Where guides come from. The app uses the backend; demo mode and tests use made-up guides.
protocol GuideSource {
    func stream(for place: Place, locality: String?) -> AsyncThrowingStream<ContentEvent, Error>
    /// The guides that are already written for these places. Never writes one or uses up a free day.
    func written(for placeIDs: [String]) async throws -> GuidesAhead
}

extension ContentService: GuideSource {}

/// Every guide seen this session, one object per place. Guides come from three places: this phone,
/// the server ahead of the tap (`prefetch`), and the server when a place is opened (`load`).
@Observable
final class GuideStore {
    @ObservationIgnored private var guides: [String: Guide] = [:]
    @ObservationIgnored private var tasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private let source: any GuideSource
    @ObservationIgnored private let shelf: GuideShelf
    /// Called when the server says the free days are used up.
    @ObservationIgnored var onPaywall: (() -> Void)?
    /// Says whether opening a guide costs nothing today.
    @ObservationIgnored var isTodayOpen: () -> Bool = { false }

    // For fetching ahead: places to ask about, when each was asked about, and the ones that will come
    // whole once today counts as one of the person's free days.
    @ObservationIgnored private var queue: [Place] = []
    @ObservationIgnored private var askedAt: [String: Date] = [:]
    @ObservationIgnored private var waitingForToday: Set<String> = []
    @ObservationIgnored private var fetching: Task<Void, Never>?

    init(source: any GuideSource, shelf: GuideShelf = GuideShelf(folder: nil)) {
        self.source = source
        self.shelf = shelf
        Task(priority: .utility) { await shelf.removeOld() }
    }

    /// The guide for a place, loaded or not. Cheap; safe to call while drawing.
    func guide(for place: Place) -> Guide {
        if let guide = guides[place.id] { return guide }
        let guide = Guide(place: place)
        guides[place.id] = guide
        return guide
    }

    /// The first photo of a guide that's here, for lists and cards.
    func photoURL(for place: Place) -> URL? {
        guide(for: place).photos.first.flatMap { URL(string: $0.url) }
    }

    // MARK: - Opening

    /// Opens a guide: at once when it's on the phone, otherwise from the server. Does nothing when
    /// it's open or on its way. One that failed is asked for again.
    func load(_ place: Place) {
        let guide = guide(for: place)
        guide.isOpened = true
        start(guide)
    }

    /// Loads the guide of a card that has been on screen for a moment. Flicking through pins would
    /// otherwise have a guide written for every one of them.
    func preview(_ place: Place) async {
        try? await Task.sleep(for: .seconds(0.5))
        if !Task.isCancelled { start(guide(for: place)) }
    }

    /// Someone subscribed. Guides that were refused for used-up free days can be asked for again.
    func unlock() {
        allow(.freeDaysUsed)
        fetchWhatWaited()
    }

    /// What stood in the way of these guides is gone. One that's on screen then loads by itself.
    func allow(_ failure: GuideFailure) {
        for guide in guides.values where guide.phase == .failed(failure) { guide.phase = .idle }
    }

    /// Forgets everything, also what's on the phone, for signing out and deleting an account.
    func clear() {
        tasks.values.forEach { $0.cancel() }
        fetching?.cancel()
        tasks = [:]
        guides = [:]
        queue = []
        askedAt = [:]
        waitingForToday = []
        fetching = nil
        Task { await shelf.removeAll() }
        AudioStore.shared.removeAll()
        Pictures.shared.removeAll()
        PlaceSnapshots.shared.removeAll()
        URLCache.shared.removeAllCachedResponses()   // earlier versions of the app kept photos there
    }

    private func start(_ guide: Guide) {
        closeIfOver(guide)
        if guide.item != nil {
            opened(guide)
            guard tasks[guide.id] == nil, mayGetMore(guide) else { return }   // one answer is enough
        } else {
            guard guide.phase == .idle || guide.phase.failure != nil else { return }
            guide.phase = .loading
        }
        tasks[guide.id] = Task { await run(guide) }
    }

    /// Photos or the narration weren't ready when this guide was kept, and the server may have them by
    /// now. It's open already, so that isn't worth one of the free days.
    private func mayGetMore(_ guide: Guide) -> Bool { guide.item?.content.isFinished == false && isTodayOpen() }

    private func run(_ guide: Guide, isSecondTry: Bool = false) async {
        if guide.item == nil, !isSecondTry, let kept = await shelf.items(for: [guide.id])[guide.id], !Task.isCancelled {
            guide.show(kept)
            closeIfOver(guide)
            if guide.item == nil {
                guide.phase = .loading
            } else {
                opened(guide)
                guard mayGetMore(guide) else { return }
            }
        }
        guide.isArriving = true
        let time = BackgroundTime("Get a guide")   // a look at Notification Center or another app shouldn't lose it
        time.begin()
        defer {
            time.end()
            guide.isArriving = false
            guide.longerOpening = nil
            if guide.audioURL == nil { guide.opening = nil }   // the narration didn't work out
        }
        do {
            for try await event in source.stream(for: guide.place, locality: nil) where !Task.isCancelled { receive(event, for: guide) }
            guard !Task.isCancelled else { return }
            guard guide.item != nil else { return fail(guide, .unavailable) }
            fetchWhatWaited()   // the server has just counted today
        } catch {
            guard !Task.isCancelled else { return }
            // With all of the text here, losing the narration at the end isn't worth an error. Someone
            // locked the phone, for example. The next time it's opened, or Listen is tapped, we ask again.
            if guide.item != nil { return tasks[guide.id] = nil }
            // iOS keeps connections open, and finds out that one has died by using it. Ask again.
            if !isSecondTry, guide.phase == .loading, (error as? URLError)?.code == .networkConnectionLost {
                return await run(guide, isSecondTry: true)
            }
            fail(guide, GuideFailure(error))
        }
    }

    private func fail(_ guide: Guide, _ failure: GuideFailure) {
        Logger.network.error("guide failed: \(String(describing: failure), privacy: .public)")
        guide.phase = .failed(failure)
        Perf.cancel(for: guide.id)
        Journey.log(.placeGuideFailed, failure.detail)
        if failure == .freeDaysUsed { onPaywall?() }
    }

    private func receive(_ event: ContentEvent, for guide: Guide) {
        switch event {
        case .photos(let photos):
            guide.photos = Guide.usable(photos)
            getReady(guide)
        case .partial(let text):
            guard guide.item == nil else { return }   // all of it is here already
            guide.phase = .writing
            guide.text = text
        case .opening(let opening):
            guard guide.opening == nil else { return guide.longerOpening = opening }
            guide.opening = opening
            getReady(guide)
        case .complete(let content):
            let opening = guide.opening
            let item = GuideShelf.Item(content: content, savedAt: .now, openUntil: guide.isOpened ? nil : Self.midnight)
            guide.show(item)
            keep([guide.id: item])   // now, because iOS may close the app before the narration is there
            // The narration's opening can be ready before all of the text is.
            if guide.audioURL == nil { guide.opening = opening }
            getReady(guide)
        }
    }

    /// Fetches what comes right after opening a guide: its first photo, big, and the first sentences.
    private func getReady(_ guide: Guide) {
        Pictures.shared.prefetch(guide.photos.prefix(1).compactMap { URL(string: $0.url) }, width: Pictures.widths.last!)
        if let opening = guide.opening { AudioStore.shared.fetch(opening.url) }
    }

    /// A guide was opened without the server. If that's what someone wanted, it stays open from now on.
    private func opened(_ guide: Guide) {
        if guide.isOpened, guide.item?.openUntil != nil {
            guide.item?.openUntil = nil
            if let item = guide.item { keep([guide.id: item]) }
        }
        getReady(guide)
    }

    private func keep(_ items: [String: GuideShelf.Item]) {
        Task { await shelf.put(items) }
    }

    // MARK: - Fetching ahead

    /// Closes the guides nobody opened that came ahead of the tap or for a card, once their time is
    /// over. For most people that's at midnight.
    func closeWhatIsOver() { guides.values.forEach(closeIfOver) }

    private static var midnight: Date? {
        Calendar.current.date(byAdding: .day, value: 1, to: Calendar.current.startOfDay(for: .now))
    }

    /// Leaves only what a card shows, once it takes the server to open a guide.
    private func closeIfOver(_ guide: Guide) {
        guard let item = guide.item, !item.isOpen else { return }
        guide.showPreview(summary: item.content.summary, photo: item.content.photos?.first)
        waitingForToday.insert(guide.id)
    }

    /// Gets the guides that are already written for places on screen, so that tapping one shows it at
    /// once. Costs no free day, and nothing gets written for it. Put the likeliest taps first.
    func prefetch(_ places: [Place]) {
        let now = Date.now
        for place in places where !place.isArea {
            let guide = guide(for: place)
            closeIfOver(guide)
            guard guide.phase == .idle else { continue }
            if let asked = askedAt[place.id], now.timeIntervalSince(asked) < 600 { continue }
            askedAt[place.id] = now
            queue.append(place)
        }
        guard !queue.isEmpty, fetching == nil else { return }
        fetching = Task {
            // Pins and rows appear together. Waiting a moment makes them one question.
            try? await Task.sleep(for: .milliseconds(80))
            while !Task.isCancelled, !queue.isEmpty {
                let places = Array(queue.prefix(GuidesAhead.mostPlaces))
                queue.removeFirst(places.count)
                await fetchAhead(places)
            }
            if !Task.isCancelled { fetching = nil }
        }
    }

    private func fetchAhead(_ places: [Place]) async {
        let kept = await shelf.items(for: places.map(\.id))
        guard !Task.isCancelled else { return }
        for (id, item) in kept {
            guard let guide = guides[id], guide.phase == .idle else { continue }
            guide.show(item)
            closeIfOver(guide)
        }

        let missing = places.map(\.id).filter { guides[$0]?.phase == .idle }
        if !missing.isEmpty {
            let ahead = try? await source.written(for: missing)
            guard !Task.isCancelled else { return }
            // When this fails nothing is lost: a guide loads when it's opened, as always. The next time the places are
            // on screen they're asked about again.
            if let ahead { receive(ahead) } else { missing.forEach { askedAt[$0] = nil } }
        }
        Pictures.shared.prefetch(places.compactMap { photoURL(for: $0) })
    }

    private func receive(_ ahead: GuidesAhead) {
        var items: [String: GuideShelf.Item] = [:]
        for content in ahead.guides {
            guard let guide = guides[content.placeId], guide.phase == .idle else { continue }
            let item = GuideShelf.Item(content: content, savedAt: .now, openUntil: ahead.includedUntil ?? .now)
            guide.show(item)
            items[guide.id] = item
        }
        if !items.isEmpty { keep(items) }
        for preview in ahead.previews {
            guard let guide = guides[preview.placeId], guide.phase == .idle else { continue }
            guide.showPreview(summary: preview.summary, photo: preview.photo)
            if ahead.includedUntil == nil { waitingForToday.insert(guide.id) }
        }
    }

    /// Fetches the guides that only the server could open, because that would have used up a free day.
    private func fetchWhatWaited() {
        closeWhatIsOver()
        let places = waitingForToday.compactMap { guides[$0]?.place }
        waitingForToday = []
        for place in places { askedAt[place.id] = nil }
        prefetch(places)
    }
}
