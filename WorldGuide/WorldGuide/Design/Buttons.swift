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
    }
}

extension Label where Title == Text, Icon == Image {
    /// For a button that fills its share of a row. Its words are never cut off, so the row knows
    /// when it's too narrow.
    func fillsButton() -> some View {
        lineLimit(1).fixedSize().frame(maxWidth: .infinity)
    }
}

extension URL {
    /// World Guide's page in the Settings app.
    static let appSettings = URL(string: UIApplication.openSettingsURLString)!
}
