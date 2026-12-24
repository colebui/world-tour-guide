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
        case .onFire: "On fire"
        }
    }

    var tint: Color {
        switch self {
        case .warmingUp: Self.color(light: 0xB26A00, dark: 0xFFB340)
        case .hot: Self.color(light: 0xC93400, dark: 0xFF9230)
        case .onFire: Self.color(light: 0xD70015, dark: 0xFF6961)
        }
    }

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
            Text(level.label)
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(level.tint)
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(level.tint.opacity(0.14), in: .capsule)
        .fixedSize()
        .accessibilityElement(children: .combine)
    }
}

nonisolated extension UIColor {
    convenience init(hex: UInt32) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
                  blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}
