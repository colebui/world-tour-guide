import CoreLocation
import MapKit
import UIKit

/// Pictures of places from Apple Maps, which are free, unlike Google's place photos. Restaurants,
/// cafés and shops get a street view (Look Around); sights and parks get a tilted 3D satellite view.
/// Results are kept in memory and in the Caches folder, so each picture is made once.
final class PlaceSnapshots {
    static let shared = PlaceSnapshots()

    private let memory = NSCache<NSString, UIImage>()
    private var running: [String: Task<UIImage?, Never>] = [:]
    private let gate = AsyncGate(limit: 3)
    private let folder: URL

    private init() {
        memory.countLimit = 150
        folder = URL.cachesDirectory.appending(path: "PlaceSnapshots", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    func image(for place: Place, size: CGSize) async -> UIImage? {
        guard place.isLocated, !place.isArea else { return nil }
        let key = "\(place.id)-\(Int(size.width))x\(Int(size.height))"
        if let image = memory.object(forKey: key as NSString) { return image }
        if let task = running[key] { return await task.value }

        let task = Task { () -> UIImage? in
            let file = folder.appending(path: key + ".jpg")
            if let image = await Self.read(file) { return image }
            await gate.enter()
            let image = await Self.render(place, size: size)
            await gate.leave()
            if let image { await Self.write(image, to: file) }
            return image
        }
        running[key] = task
        let image = await task.value
        running[key] = nil
        if let image { memory.setObject(image, forKey: key as NSString) }
        return image
    }

    // MARK: - Rendering

    private static func render(_ place: Place, size: CGSize) async -> UIImage? {
        switch place.category {
        case .food, .coffee, .drinks, .nightlife, .shopping, .other:
            if let image = await streetView(place.coordinate, size: size) { return image }
            return await satellite(place.coordinate, size: size)
        default:
            if let image = await satellite(place.coordinate, size: size) { return image }
            return await streetView(place.coordinate, size: size)
        }
    }

    private static func streetView(_ coordinate: CLLocationCoordinate2D, size: CGSize) async -> UIImage? {
        guard let scene = try? await MKLookAroundSceneRequest(coordinate: coordinate).scene else { return nil }
        let options = MKLookAroundSnapshotter.Options()
        options.size = size
        return try? await MKLookAroundSnapshotter(scene: scene, options: options).snapshot.image
    }

    private static func satellite(_ coordinate: CLLocationCoordinate2D, size: CGSize) async -> UIImage? {
        let options = MKMapSnapshotter.Options()
        options.size = size
        options.preferredConfiguration = MKImageryMapConfiguration(elevationStyle: .realistic)
        options.camera = MKMapCamera(lookingAtCenter: coordinate, fromDistance: 520, pitch: 55, heading: 25)
        return try? await MKMapSnapshotter(options: options).start().image
    }

    // MARK: - Disk

    @concurrent private static func read(_ file: URL) async -> UIImage? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        return UIImage(data: data)?.preparingForDisplay()
    }

    @concurrent private static func write(_ image: UIImage, to file: URL) async {
        try? image.jpegData(compressionQuality: 0.82)?.write(to: file, options: .atomic)
    }
}

/// Lets a few tasks through at a time, in order. MapKit refuses snapshots when asked for many at once.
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
        if waiting.isEmpty { active -= 1 } else { waiting.removeFirst().resume() }
    }
}
