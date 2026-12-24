import CoreLocation
import SwiftUI

/// Discover: what's on in this city, like a bar's weekly karaoke. Draws nothing until there's data.
struct EventsSection: View {
    let coordinate: CLLocationCoordinate2D
    let cityName: String?
    let onOpen: (Place) -> Void

    var body: some View { EmptyView() }
}
