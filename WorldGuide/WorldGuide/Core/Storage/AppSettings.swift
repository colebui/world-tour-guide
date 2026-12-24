import Foundation
import Observation

/// Choices kept on this phone.
@Observable
final class AppSettings {
    /// Start the narration as soon as a guide opens.
    var autoPlay: Bool { didSet { defaults.set(autoPlay, forKey: Key.autoPlay) } }
    var narrationSpeed: Double { didSet { defaults.set(narrationSpeed, forKey: Key.narrationSpeed) } }
    var hasFinishedSetup: Bool { didSet { defaults.set(hasFinishedSetup, forKey: Key.setup) } }
    /// What the person is into, in `Interest.allCases` order.
    var interests: [Interest] { didSet { defaults.set(interests.map(\.rawValue), forKey: Key.interests) } }

    static let speeds: [Double] = [0.75, 1, 1.25, 1.5, 2]

    private enum Key {
        static let autoPlay = "autoPlayGuides"
        static let narrationSpeed = "narrationSpeed"
        static let setup = "hasFinishedSetup"
        static let interests = "exploreInterests"   // same key as before the redesign, so picks carry over
    }

    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        autoPlay = defaults.bool(forKey: Key.autoPlay)
        narrationSpeed = defaults.object(forKey: Key.narrationSpeed) as? Double ?? 1
        hasFinishedSetup = defaults.bool(forKey: Key.setup)
        interests = (defaults.stringArray(forKey: Key.interests))?.compactMap(Interest.init) ?? Interest.defaults
    }

    func toggle(_ interest: Interest) {
        interests = Interest.allCases.filter { interests.contains($0) != ($0 == interest) }
    }
}
