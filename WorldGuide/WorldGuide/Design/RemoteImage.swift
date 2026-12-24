import SwiftUI

/// The one view every screen uses for a picture from the web. Only https addresses are loaded.
/// "Make World Guide 10x faster" owns what happens inside (caching, decoding off the main thread).
struct RemoteImage<Placeholder: View>: View {
    let url: URL?
    @ViewBuilder var placeholder: () -> Placeholder

    var body: some View {
        AsyncImage(url: url?.scheme == "https" ? url : nil, transaction: Transaction(animation: .appMedium)) { phase in
            if case .success(let image) = phase {
                image.resizable().scaledToFill()
            } else {
                placeholder()
            }
        }
    }
}
