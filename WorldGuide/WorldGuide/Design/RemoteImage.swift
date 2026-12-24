import SwiftUI

/// The one view every screen uses for a picture from the web. It fills its space, and picks the size
/// to download from how big that space is. Only https addresses are loaded.
struct RemoteImage<Placeholder: View>: View {
    let url: URL?
    /// Called once the picture is on screen in its own size, not a smaller one that stood in for it.
    var onShown: () -> Void = {}
    /// Called when it couldn't be loaded.
    var onFailed: () -> Void = {}
    @ViewBuilder var placeholder: () -> Placeholder

    @State private var width: Int?
    @State private var loaded: Loaded?

    /// Keeps the picture with its address, because SwiftUI can give this view another one to show.
    private struct Loaded {
        let request: Request
        let image: UIImage
    }

    private struct Request: Equatable {
        let url: URL
        let width: Int
    }

    var body: some View {
        let request = self.request
        Color.clear
            .onGeometryChange(for: Int.self) { Pictures.width(toFill: $0.size) } action: { width = $0 }
            .overlay {
                if let image {
                    Image(uiImage: image).resizable().scaledToFill()
                } else {
                    placeholder()
                }
            }
            .task(id: request) {
                guard let request, loaded?.request != request else { return }
                let image = await Pictures.shared.picture(request.url, width: request.width)
                guard !Task.isCancelled else { return }
                guard let image else { return onFailed() }
                withAnimation(.appMedium) { loaded = Loaded(request: request, image: image) }
                onShown()
            }
    }

    private var request: Request? {
        guard let url, url.scheme == "https", let width else { return nil }
        return Request(url: url, width: width)
    }

    /// The loaded picture, or a smaller one from memory until it's there, so nothing flashes.
    private var image: UIImage? {
        guard let url, url.scheme == "https" else { return nil }
        if let loaded, loaded.request.url == url { return loaded.image }
        return Pictures.shared.ready(url)
    }
}
