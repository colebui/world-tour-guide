import MapKit

/// How to get to a place. Walking and driving use Apple's directions (free); transit uses Google's.
nonisolated enum TransportMode: String, CaseIterable, Identifiable, Sendable {
    case walk, transit, drive

    var id: String { rawValue }

    var label: String {
        switch self {
        case .walk: "Walk"
        case .transit: "Transit"
        case .drive: "Drive"
        }
    }

    var symbol: String {
        switch self {
        case .walk: "figure.walk"
        case .transit: "tram.fill"
        case .drive: "car.fill"
        }
    }

    var appleTransportType: MKDirectionsTransportType {
        switch self {
        case .walk: .walking
        case .transit: .transit
        case .drive: .automobile
        }
    }

    /// Passed to Apple Maps when handing off turn-by-turn directions.
    var appleMapsMode: String {
        switch self {
        case .walk: MKLaunchOptionsDirectionsModeWalking
        case .transit: MKLaunchOptionsDirectionsModeTransit
        case .drive: MKLaunchOptionsDirectionsModeDriving
        }
    }
}
