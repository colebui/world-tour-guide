import Foundation

/// City names as people say them. Apple writes some the way the locals do, in English too ("Lisboa"), or adds a district
/// ("Prague 2"). iOS knows in every language what the cities of its time zones are called, so for those it's asked.
nonisolated enum CityName {
    /// `name` is Apple's, like "Lisboa, Portugal", and the rest is what Apple knows about the same spot.
    static func asSpoken(_ name: String, country: String?, region: Locale.Region?, zone: TimeZone?, locale: Locale = .current) -> String {
        var name = name
        // Apple writes "Cork Ireland", but here the city ends at the first comma.
        if let country, name.hasSuffix(" \(country)"), !name.hasSuffix(", \(country)") {
            name = "\(name.dropLast(country.count + 1)), \(country)"
        }
        var parts = name.components(separatedBy: ", ")
        guard let zone, let region else { return name }
        let locals = Locale(identifier: Locale.Language(components: .init(languageCode: nil, region: region)).maximalIdentifier)
        let city = parts[0].replacing(#/ (\d{1,2}|[A-ZÆØÅ]{1,2})$/#, with: "")
        let spoken = Self.city(of: zone, in: locale)
        guard city == spoken || city == Self.city(of: zone, in: locals) else { return name }
        parts[0] = spoken
        return parts.joined(separator: ", ")
    }

    /// "Lisbon" for the time zone of Portugal.
    private static func city(of zone: TimeZone, in locale: Locale) -> String {
        let format = DateFormatter()
        format.locale = locale
        format.timeZone = zone
        format.dateFormat = "VVV"
        return format.string(from: .now)
    }
}
