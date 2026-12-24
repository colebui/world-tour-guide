import CoreLocation

/// Distances in the units of the phone's region.
nonisolated enum DistanceText {
    private typealias Style = Measurement<UnitLength>.FormatStyle

    /// "350 ft", "0.6 mi", "2.4 mi" or "1.2 km".
    static func short(_ meters: CLLocationDistance, locale: Locale = .current) -> String {
        let distance = Measurement(value: meters, unit: UnitLength.meters)
        // Just below one, iOS says "0.59 mi". That's more exact than anything it says about longer ways.
        let usesMiles = locale.measurementSystem != .metric
        let far = distance.converted(to: usesMiles ? .miles : .kilometers)
        if (usesMiles ? 0.5..<1 : 0.9..<1).contains(far.value) {
            let number = FloatingPointFormatStyle<Double>(locale: locale).precision(.fractionLength(0...1))
            return Style(width: .abbreviated, locale: locale, usage: .asProvided, numberFormatStyle: number).format(far)
        }
        return Style(width: .abbreviated, locale: locale, usage: .road).format(distance)
    }

    /// "350 feet" or "100 meters", for sentences.
    static func long(_ meters: CLLocationDistance, locale: Locale = .current) -> String {
        Style(width: .wide, locale: locale, usage: .road).format(Measurement(value: meters, unit: .meters))
    }
}
