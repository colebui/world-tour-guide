import SwiftUI

/// Values from Cole's shared UI guide (docs/UI-GUIDE.md in the admin console repo). Screens use
/// these names instead of raw numbers, so the app, the console and Larpify stay in step.
nonisolated enum Radius {
    static let small: CGFloat = 10
    static let medium: CGFloat = 14
    static let card: CGFloat = 20
    static let sheet: CGFloat = 28
}

nonisolated enum Space {
    static let xs: CGFloat = 4
    static let s: CGFloat = 8
    static let m: CGFloat = 12
    static let l: CGFloat = 16
    static let xl: CGFloat = 24
    static let xxl: CGFloat = 32
    /// Distance from the screen edge to content.
    static let gutter: CGFloat = 20
}

extension Color {
    /// Brand violet. The asset has a light and a dark value, and is also the app's tint.
    static let brand = Color.accentColor
    static let page = Color(.systemGroupedBackground)
    static let surface = Color(.secondarySystemGroupedBackground)
    static let fill = Color(.tertiarySystemFill)
}

extension LinearGradient {
    /// Used for the brand mark and the trip planner only.
    static let brand = LinearGradient(
        colors: [Color(red: 0.77, green: 0.66, blue: 1.0),
                 Color(red: 0.48, green: 0.31, blue: 0.88),
                 Color(red: 0.29, green: 0.16, blue: 0.66)],
        startPoint: .topLeading, endPoint: .bottomTrailing)
}

extension Font {
    /// Rounded bold, for the brand name and big standalone numbers.
    static func brand(_ style: Font.TextStyle) -> Font { .system(style, design: .rounded, weight: .bold) }
}

extension Animation {
    /// Page enters, sheets, anything that travels.
    static let appSlow = Animation.smooth(duration: 0.46)
    /// Controls and crossfades.
    static let appMedium = Animation.smooth(duration: 0.28)
    /// Taps and toggles only.
    static let appPop = Animation.spring(duration: 0.35, bounce: 0.3)
}

// MARK: - Press feedback

/// Shrinks slightly while pressed. For custom cards and rows; real buttons use the system styles.
struct PressableStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.97 : 1)
            .opacity(configuration.isPressed && reduceMotion ? 0.7 : 1)
            .animation(.appPop, value: configuration.isPressed)
    }
}

extension ButtonStyle where Self == PressableStyle {
    static var pressable: PressableStyle { PressableStyle() }
}

// MARK: - Entrance

/// Content rises 10 points and fades in, a little later for each item in a group.
private struct RiseIn: ViewModifier {
    let index: Int
    @State private var isShown = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .opacity(isShown ? 1 : 0)
            .offset(y: isShown || reduceMotion ? 0 : 10)
            .onAppear {
                guard !isShown else { return }
                withAnimation(reduceMotion ? nil : .appSlow.delay(Double(min(index, 6)) * 0.045)) { isShown = true }
            }
    }
}

extension View {
    func riseIn(_ index: Int = 0) -> some View { modifier(RiseIn(index: index)) }

    /// A plain opaque card. Content never sits on glass.
    func card(padding: CGFloat = Space.l, radius: CGFloat = Radius.card) -> some View {
        self
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.surface, in: .rect(cornerRadius: radius, style: .continuous))
    }
}
