import SwiftUI

/// Walk mode's settings. "Add nearby walking alerts" owns this folder. Shown from Settings and as
/// its own sheet from the map.
struct NearbyAlertsSettingsView: View {
    var body: some View {
        ContentUnavailableView("Walk mode", systemImage: "figure.walk.motion",
                               description: Text("Alerts for good places you pass are on their way."))
            .navigationTitle("Walk mode")
            .navigationBarTitleDisplayMode(.inline)
    }
}
