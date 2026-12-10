import SwiftUI
import UIKit

/// Tokens from Cole's shared UI guide (ui-guide/UI-GUIDE.md) used by the newer screens.
extension Color {
    /// Brand violet: #7a4fe0 light, #ad87ff dark.
    static let brand = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0xad / 255, green: 0x87 / 255, blue: 0xff / 255, alpha: 1)
            : UIColor(red: 0x7a / 255, green: 0x4f / 255, blue: 0xe0 / 255, alpha: 1)
    })

    /// Brand gradient for hero marks (#c4a8ff → #7a4fe0 → #4b2aa8).
    static let brandGradient = LinearGradient(
        colors: [Color(red: 0xc4 / 255, green: 0xa8 / 255, blue: 0xff / 255),
                 Color(red: 0x7a / 255, green: 0x4f / 255, blue: 0xe0 / 255),
                 Color(red: 0x4b / 255, green: 0x2a / 255, blue: 0xa8 / 255)],
        startPoint: .topLeading, endPoint: .bottomTrailing)
}

/// Capsule-ish press feedback from the guide: scale to 0.96, never a color flash alone.
struct PressScaleStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.96 : 1)
            .animation(.spring(duration: 0.25, bounce: 0.3), value: configuration.isPressed)
    }
}
