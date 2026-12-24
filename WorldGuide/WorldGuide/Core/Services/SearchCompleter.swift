import MapKit
import Observation

/// Suggestions while typing, from Apple (free) and biased toward an area.
@Observable
final class SearchCompleter {
    private(set) var suggestions: [MKLocalSearchCompletion] = []
    /// False until Apple answers for the first time, so "No Results" doesn't show while it's looking.
    private(set) var hasAnswered = false

    @ObservationIgnored private let completer = MKLocalSearchCompleter()
    @ObservationIgnored private let delegate = Delegate()

    /// `citiesOnly` leaves out shops, sights and street addresses.
    init(citiesOnly: Bool = false) {
        completer.resultTypes = citiesOnly ? .address : [.address, .pointOfInterest]
        if citiesOnly { completer.addressFilter = MKAddressFilter(including: [.locality, .administrativeArea]) }
        completer.delegate = delegate
        delegate.onResults = { [weak self] results in
            self?.suggestions = results
            self?.hasAnswered = true
        }
    }

    func update(query: String, near region: MKCoordinateRegion? = nil) {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return clear() }
        if let region { completer.region = region }
        completer.queryFragment = query
    }

    func clear() {
        completer.cancel()
        suggestions = []
        hasAnswered = false
    }

    /// MapKit calls its delegate on the main thread, the one this completer was made on.
    private final class Delegate: NSObject, MKLocalSearchCompleterDelegate {
        var onResults: (([MKLocalSearchCompletion]) -> Void)?

        func completerDidUpdateResults(_ completer: MKLocalSearchCompleter) { onResults?(completer.results) }
        func completer(_ completer: MKLocalSearchCompleter, didFailWithError error: Error) { onResults?([]) }
    }
}
