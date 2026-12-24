import CoreLocation
import MapKit
import UIKit

/// Pictures of places from Apple Maps, which are free, unlike Google's place photos. Restaurants,
/// cafés and shops get a street view (Look Around); sights and parks get a tilted 3D satellite view.
/// Results are kept in memory and in the Caches folder, so each picture is made once.
final class PlaceSnapshots {
    static let shared = PlaceSnapshots()

    enum Size: Equatable {
        /// One size for every card, so the picture is already there on the next screen.
        case small
        /// As big as the view that shows it, so nothing is cut off, such as Apple's name in the corner.
        case exact(CGSize)

        fileprivate var points: CGSize {
            switch self {
            case .small: CGSize(width: 260, height: 170)
            case .exact(let size): CGSize(width: size.width.rounded(), height: size.height.rounded())
            }
        }
    }

    private let memory = NSCache<NSString, UIImage>()
    private var running: [String: Task<UIImage?, Never>] = [:]
    private let gate = AsyncGate(limit: 3)
    private let folder = CacheFolder("PlaceSnapshots")

    private init() {
        memory.totalCostLimit = 100_000_000   // bytes
        Task(priority: .utility) { [folder] in await folder.removeOld() }
    }

    /// The picture if it's in memory, or the small one when need be. For drawing without a flash.
    func ready(for place: Place, size: Size = .small) -> UIImage? {
        [size, .small].lazy.compactMap { self.memory.object(forKey: Self.key(place, $0) as NSString) }.first
    }

    func image(for place: Place, size: Size) async -> UIImage? {
        guard place.isLocated, !place.isArea else { return nil }
        let key = Self.key(place, size)
        if let image = memory.object(forKey: key as NSString) { return image }
        if let task = running[key] { return await task.value }

        let task = Task { () -> UIImage? in
            let file = folder.file(for: key, type: "jpg")
            if let image = await Self.read(file) { return image }
            await gate.enter()
            let image = await Task.isCancelled ? nil : Self.render(place, size: size.points)
            await gate.leave()
            if let image { await Self.write(image, to: file, in: folder) }
            return image
        }
        running[key] = task
        let image = await task.value
        guard !task.isCancelled else { return nil }
        running[key] = nil
        if let image { memory.setObject(image, forKey: key as NSString, cost: Self.bytes(in: image)) }
        return image
    }

    /// Also drops what's still being made.
    func removeAll() {
        running.values.forEach { $0.cancel() }
        running = [:]
        memory.removeAllObjects()
        folder.removeAll()
    }

    private static func key(_ place: Place, _ size: Size) -> String {
        "\(place.id)-\(Int(size.points.width))x\(Int(size.points.height))"
    }

    private static func bytes(in image: UIImage) -> Int {
        Int(image.size.width * image.scale * image.size.height * image.scale) * 4
    }

    // MARK: - Rendering

    private static func render(_ place: Place, size: CGSize) async -> UIImage? {
        switch place.category {
        case .food, .coffee, .drinks, .nightlife, .shopping, .other:
            if let image = await streetView(place.coordinate, size: size) { return image }
            return await satellite(place, size: size)
        default:
            if let image = await satellite(place, size: size) { return image }
            return await streetView(place.coordinate, size: size)
        }
    }

    private static func streetView(_ coordinate: CLLocationCoordinate2D, size: CGSize) async -> UIImage? {
        guard let scene = try? await MKLookAroundSceneRequest(coordinate: coordinate).scene else { return nil }
        let options = MKLookAroundSnapshotter.Options()
        options.size = size
        return try? await MKLookAroundSnapshotter(scene: scene, options: options).snapshot.image
    }

    private static func satellite(_ place: Place, size: CGSize) async -> UIImage? {
        let options = MKMapSnapshotter.Options()
        options.size = size
        options.preferredConfiguration = MKImageryMapConfiguration(elevationStyle: .realistic)
        options.camera = MKMapCamera(lookingAtCenter: place.coordinate, fromDistance: 520, pitch: 55, heading: heading(for: place))
        return try? await MKMapSnapshotter(options: options).start().image
    }

    /// Which way the camera looks. Always the same for a place, but often another way for its
    /// neighbor, or a church and the lift next to it would get the same picture.
    static func heading(for place: Place) -> Double {
        let angles: [Double] = [-60, -25, 10, 45, 80]
        return angles[place.id.utf8.reduce(0) { ($0 * 33 + Int($1)) % 9_973 } % angles.count]
    }

    // MARK: - Disk

    @concurrent private static func read(_ file: URL) async -> UIImage? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        return UIImage(data: data)?.preparingForDisplay()
    }

    @concurrent private static func write(_ image: UIImage, to file: URL, in folder: CacheFolder) async {
        guard let data = image.jpegData(compressionQuality: 0.82), !Task.isCancelled else { return }
        try? folder.write(data, to: file)
        if Task.isCancelled { try? FileManager.default.removeItem(at: file) }   // `removeAll` was just before us
    }
}

/// Lets a few tasks through at a time, because MapKit refuses snapshots when asked for many at once.
/// The last to ask goes first: that's the picture someone just scrolled to.
actor AsyncGate {
    private let limit: Int
    private var active = 0
    private var waiting: [CheckedContinuation<Void, Never>] = []

    init(limit: Int) { self.limit = limit }

    func enter() async {
        if active < limit { active += 1; return }
        await withCheckedContinuation { waiting.append($0) }
    }

    func leave() {
        if waiting.isEmpty { active -= 1 } else { waiting.removeLast().resume() }
    }
}
