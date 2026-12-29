import Foundation

nonisolated extension Data {
    /// Saves it on this phone only: not even in a backup, and encrypted until the phone is first unlocked. After that it can
    /// also be read while the phone is locked in a pocket.
    func writePrivately(to url: URL) throws {
        var url = url
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        #if os(iOS)
        try write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try write(to: url, options: .atomic)
        #endif
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
    }
}
