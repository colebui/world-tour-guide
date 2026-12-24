import SwiftUI

/// How much attention a place is getting right now. Raw values match the backend.
/// "Add hot meter and local events" owns the score behind these (40, 60 and 80 out of 100).
nonisolated enum HeatLevel: String, Codable, CaseIterable, Comparable, Sendable {
    case warmingUp = "warming_up"
    case hot
    case onFire = "on_fire"

    var label: String {
        switch self {
        case .warmingUp: "Warming up"
        case .hot: "Hot"
        case .onFire: "Red hot"   // "On fire" next to a church can be taken literally
        }
    }

    var tint: Color {
        switch self {
        // At least 4.5 to 1 against the badge behind the word, which is easy to read at this size.
        // Also in a sheet in dark mode, where the gray is lighter.
        case .warmingUp: Self.color(light: 0x8F5400, dark: 0xFFB340)
        case .hot: Self.color(light: 0xB02E00, dark: 0xFF9230)
        case .onFire: Self.color(light: 0xBE0012, dark: 0xFF8078)
        }
    }

    /// Behind the word on a badge.
    var badge: Color { tint.opacity(0.14) }

    static func < (a: HeatLevel, b: HeatLevel) -> Bool {
        allCases.firstIndex(of: a)! < allCases.firstIndex(of: b)!
    }

    private static func color(light: UInt32, dark: UInt32) -> Color {
        Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) })
    }
}

/// A flame that always comes with a word, so it never relies on color alone.
struct HeatBadge: View {
    let level: HeatLevel

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "flame.fill")
            Text(level.label).lineLimit(1).minimumScaleFactor(0.5)   // at the largest sizes it's wider than a row
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(level.tint)
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(level.badge, in: .capsule)
        .fixedSize(horizontal: false, vertical: true)   // a stack that is short of height shrinks the word too
        .accessibilityElement(children: .combine)
    }
}

nonisolated extension UIColor {
    convenience init(hex: UInt32) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
                  blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}
