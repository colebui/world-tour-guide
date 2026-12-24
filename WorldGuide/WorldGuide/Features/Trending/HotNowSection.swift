import CoreLocation
import SwiftUI

/// Discover: places gaining attention in this city. Draws nothing until there's data.
struct HotNowSection: View {
    let coordinate: CLLocationCoordinate2D
    let cityName: String?
    let onOpen: (Place) -> Void

    var body: some View { EmptyView() }
}
