import UIKit

/// Loads photos from the web: only as big as they're shown, decoded off the main thread, and kept on
/// the phone. Photos are Wikimedia's, which has every picture ready in a few standard widths.
final class Pictures {
    static let shared = Pictures()

    /// The widths we use. Wikimedia makes any other width on request, which is slow and rationed.
    nonisolated static let widths = [250, 500, 960, 1280]

    private let memory = NSCache<NSString, UIImage>()
    private var running: [URL: Task<UIImage?, Never>] = [:]
    private let session: URLSession

    init() {
        memory.totalCostLimit = 80_000_000   // bytes
        let configuration = URLSessionConfiguration.default
        configuration.urlCache = URLCache(memoryCapacity: 0, diskCapacity: 200_000_000,
                                          directory: .cachesDirectory.appending(path: "Pictures"))
        // Wikimedia asks every app to say what it is and where to find out more.
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1"
        configuration.httpAdditionalHeaders = ["User-Agent": "WorldGuide/\(version) (https://github.com/colebui/world-tour-guide)"]
        session = URLSession(configuration: configuration)
    }

    /// The photo if it's in memory, in the best size there is. For drawing without a flash.
    func ready(_ url: URL) -> UIImage? {
        Self.widths.reversed().lazy.compactMap { self.memory.object(forKey: Self.key(url, $0)) }.first
    }

    func picture(_ url: URL, width: Int) async -> UIImage? { await picture(url, width: width, isAhead: false) }

    /// Gets pictures before they're needed. Not in Low Data Mode.
    func prefetch(_ urls: [URL], width: Int = widths[0]) {
        for url in urls where memory.object(forKey: Self.key(url, width)) == nil {
            Task(priority: .utility) { _ = await picture(url, width: width, isAhead: true) }
        }
    }

    private func picture(_ url: URL, width: Int, isAhead: Bool) async -> UIImage? {
        if let image = memory.object(forKey: Self.key(url, width)) { return image }
        let address = Self.address(of: url, width: width)
        if let image = await running[address]?.value { return image }
        let task = Task { await Self.load(address, isAhead: isAhead, with: session) }
        running[address] = task
        let image = await task.value
        running[address] = nil
        if let image { memory.setObject(image, forKey: Self.key(url, width), cost: image.bytes) }
        return image
    }

    func removeAll() {
        memory.removeAllObjects()
        session.configuration.urlCache?.removeAllCachedResponses()
    }

    /// The smallest width that looks sharp in a space this big: two pixels to a point. Most photos are
    /// half as wide again as they're high, so in a tall space the height decides.
    nonisolated static func width(toFill space: CGSize) -> Int {
        let needed = max(space.width, space.height * 1.4) * 2
        return widths.first { Double($0) >= needed * 0.95 } ?? widths.last!
    }

    /// Our server stores the address of the 1280-pixel version. The others differ only in that number.
    /// Photos that are smaller than that have an address without one, and come as they are.
    nonisolated static func address(of url: URL, width: Int) -> URL {
        guard url.host() == "upload.wikimedia.org" else { return url }
        return URL(string: url.absoluteString.replacingOccurrences(of: "/1280px-", with: "/\(width)px-")) ?? url
    }

    private static func key(_ url: URL, _ width: Int) -> NSString { address(of: url, width: width).absoluteString as NSString }

    @concurrent private static func load(_ address: URL, isAhead: Bool, with session: URLSession) async -> UIImage? {
        var request = URLRequest(url: address, cachePolicy: .returnCacheDataElseLoad)   // a photo doesn't change
        request.allowsConstrainedNetworkAccess = !isAhead
        guard let (data, response) = try? await session.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return await UIImage(data: data)?.byPreparingForDisplay()
    }
}

extension UIImage {
    /// How much memory it takes once decoded.
    var bytes: Int { Int(size.width * scale * size.height * scale) * 4 }
}
