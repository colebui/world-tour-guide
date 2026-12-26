import Foundation

nonisolated extension URL {
    /// Links to sources come from the web, so only ones a browser would open are kept.
    init?(webAddress text: String?) {
        guard let url = text.flatMap(URL.init(string:)), ["https", "http"].contains(url.scheme?.lowercased()) else { return nil }
        self = url
    }

    /// "forbes.com" for a page on www.forbes.com.
    var siteName: String {
        let host = host() ?? ""
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }
}
