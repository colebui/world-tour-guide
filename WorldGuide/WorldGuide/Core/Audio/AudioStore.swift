import Foundation

/// Decides which file the player opens for a narration. "Make World Guide 10x faster" owns this:
/// it can hand back a file already on the phone instead of the web address.
enum AudioStore {
    static func playableURL(for remote: URL) async -> URL { remote }
}
