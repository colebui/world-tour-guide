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
    static let gutter: CGFloat = 16
}

extension Color {
    /// Brand violet, for text and icons. The asset has a light and a dark value, and is also the
    /// app's tint. Named here because on a map `Color.accentColor` is iOS's blue instead.
    static let brand = Color("AccentColor")
    /// Brand violet behind white text. The same in light and dark mode, and dark enough for both.
    static let brandFill = Color(hex: 0x7A4FE0)
    static let page = Color(.systemGroupedBackground)
    static let surface = Color(.secondarySystemGroupedBackground)
    static let fill = Color(.tertiarySystemFill)
    /// Behind violet words, over a white or black background. Darker, or over gray, they'd be hard to read.
    static let brandTint = Color.brand.opacity(0.1)
}

nonisolated extension Color {
    init(hex: UInt32) {
        self.init(red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
    }

    // Apple's colors, in the darker shades it uses for Increase Contrast. White text is easy to read
    // on them in light and dark mode, which it isn't on .orange or .green.
    static let blueFill = Color(hex: 0x1E6EF4)
    static let orangeFill = Color(hex: 0xC55300)
    static let pinkFill = Color(hex: 0xE7124D)
    static let brownFill = Color(hex: 0x956D51)
    static let greenFill = Color(hex: 0x008932)
    static let purpleFill = Color(hex: 0xB02FC2)
    static let redFill = Color(hex: 0xE9152D)
    static let indigoFill = Color(hex: 0x564ADE)
    static let tealFill = Color(hex: 0x008198)
    static let grayFill = Color(hex: 0x6C6C70)
}

extension LinearGradient {
    /// For the brand mark and big symbols.
    static let brand = LinearGradient(colors: [Color(hex: 0xC4A8FF), Color(hex: 0x7A4FE0), Color(hex: 0x4A29A8)],
                                      startPoint: .topLeading, endPoint: .bottomTrailing)
    /// Behind white text, so without the pale end. For the trip planner.
    static let brandFill = LinearGradient(colors: [Color(hex: 0x7A4FE0), Color(hex: 0x4A29A8)],
                                          startPoint: .topLeading, endPoint: .bottomTrailing)
}

extension Font {
    /// Rounded bold, for the brand name, the pages of the first run and big standalone numbers.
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

extension AnyTransition {
    /// Slides in from an edge, or only fades for people who prefer less motion.
    static func slideIn(from edge: Edge, reduceMotion: Bool) -> AnyTransition {
        reduceMotion ? .opacity : .move(edge: edge).combined(with: .opacity)
    }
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

/// Inside a button `.primary` and `.secondary` are shades of its tint, so text there uses colors.
/// Those don't change when the button is disabled, and this makes up for it.
private struct FadesWhenDisabled: ViewModifier {
    @Environment(\.isEnabled) private var isEnabled

    func body(content: Content) -> some View { content.opacity(isEnabled ? 1 : 0.4) }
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

    func fadesWhenDisabled() -> some View { modifier(FadesWhenDisabled()) }

    /// For a bar at the bottom edge, in a `safeAreaInset`: the page fades out behind it, so no words show through. iOS does
    /// that itself for a `safeAreaBar`, but not always enough, and not at all on iOS 27.0 to 27.2. It also gives such a bar
    /// the dark look while a photo is behind it, and then this fade would be black on a white page.
    func fadesPageBehind(_ page: Color) -> some View {
        frame(maxWidth: .infinity).background {
            VStack(spacing: 0) {
                LinearGradient(colors: [page.opacity(0), page], startPoint: .top, endPoint: .bottom).frame(height: Space.xl)
                    .allowsHitTesting(false)
                page   // takes taps, or they'd reach buttons nobody can see
            }
            .padding(.top, -Space.xl)
            .ignoresSafeArea()
        }
    }

    /// A plain opaque card. Content never sits on glass.
    func card(padding: CGFloat = Space.l, radius: CGFloat = Radius.card) -> some View {
        self
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.surface, in: .rect(cornerRadius: radius, style: .continuous))
    }

    /// The small second line of a title bar. iOS 26 writes a `navigationSubtitle` in Helvetica there, whatever font it's given.
    func subtitle(_ text: String) -> some View {
        toolbar {
            if !text.isEmpty {
                ToolbarItem(placement: .subtitle) { Text(text).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
            }
        }
    }

    /// A sheet that opens half as high as the screen. iOS lets the page behind it shine through,
    /// which makes a list hard to read, so this one is opaque.
    func halfSheet() -> some View {
        solidTitleBar().presentationDetents([.medium, .large]).presentationBackground(Color.page)
    }

    /// Nothing shows through the title once a page is scrolled. iOS's soft edge turns gray over colors, the title turns
    /// white on it, and words run through it. The tabs pass this on to their pages, but a sheet needs its own.
    func solidTitleBar() -> some View { scrollEdgeEffectStyle(titleBarEdge, for: .top) }

    private var titleBarEdge: ScrollEdgeEffectStyle {
        #if compiler(>=6.4)
        // Apps built with the iOS 27 SDK get an edge like this by itself, and only once something is under it.
        if #available(iOS 27, *) { return .automatic }
        #endif
        return .hard
    }
}
