import SwiftUI

extension View {
    /// The one button a screen or card is about: white on brand violet.
    func mainButton() -> some View { buttonStyle(.borderedProminent).tint(.brandFill) }
}

/// Buttons side by side when there's room for their words, otherwise one below the other.
struct ButtonRow<Content: View>: View {
    @ViewBuilder var content: () -> Content

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Space.s, content: content)
            VStack(alignment: .leading, spacing: Space.s, content: content)
        }
        .labelStyle(.level)
    }
}

/// A main button with a second and a third one. When they don't fit in one row, the main one gets a
/// row of its own.
struct ActionRow<Main: View, Others: View>: View {
    @ViewBuilder var main: () -> Main
    @ViewBuilder var others: () -> Others

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Space.s) {
                main()
                others()
            }
            VStack(spacing: Space.s) {
                main()
                HStack(spacing: Space.s, content: others)
            }
        }
        .labelStyle(.level)
    }
}

extension Label where Title == Text, Icon == Image {
    /// For a button that fills its share of a row. Its words are never cut off, so the row knows
    /// when it's too narrow.
    func fillsButton() -> some View {
        lineLimit(1).fixedSize().frame(maxWidth: .infinity)
    }
}

/// For buttons side by side. Some symbols are taller than the words, and their buttons would be too, so
/// here only the words count.
struct LevelLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        Label { configuration.title } icon: { configuration.icon.frame(height: 1) }.labelStyle(.titleAndIcon)
    }
}

/// Only the icon, in a button as high as those with words next to it.
struct LoneIconLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        ZStack {
            Text(verbatim: " ").hidden()
            Label(configuration).labelStyle(.iconOnly).frame(height: 1)
        }
    }
}

extension LabelStyle where Self == LevelLabelStyle {
    static var level: Self { .init() }
}

extension LabelStyle where Self == LoneIconLabelStyle {
    static var loneIcon: Self { .init() }
}

extension URL {
    /// World Guide's page in the Settings app.
    static let appSettings = URL(string: UIApplication.openSettingsURLString)!
}
