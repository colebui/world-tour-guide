import Observation

/// How hot each place is, by place ID. "Add hot meter and local events" owns this folder. Cards,
/// rows and pins read it, so it must be cheap: look up, never fetch, while drawing.
@Observable
final class HeatStore {
    private(set) var levels: [String: HeatLevel] = [:]

    func level(for placeID: String) -> HeatLevel? { levels[placeID] }
}
