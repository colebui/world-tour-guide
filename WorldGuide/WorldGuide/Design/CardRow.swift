import SwiftUI

/// The symbol in front of a row's words. They all take up the same width, so the words line up, and
/// it grows with the text.
struct RowSymbol: View {
    static let width: CGFloat = 28
    let name: String
    @ScaledMetric private var width = RowSymbol.width

    var body: some View { Image(systemName: name).frame(width: width) }
}

/// A label with its symbol and its words side by side. In very large text iOS's own style lets the words run under the
/// symbol, and a second line starts too far to the right.
struct RowLabelStyle: LabelStyle {
    @ScaledMetric private var width = RowSymbol.width

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: Space.m) {
            configuration.icon.imageScale(.large).frame(width: width)   // as large as iOS draws them in a list
            configuration.title
        }
    }
}

extension LabelStyle where Self == RowLabelStyle {
    static var row: RowLabelStyle { RowLabelStyle() }
}

/// A row in a card that goes somewhere, such as "Show on map" on a guide page.
struct CardRow: View {
    let title: String
    let symbol: String
    var arrow = "chevron.right"
    let action: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Button(action: action) {
            HStack(spacing: Space.m) {
                RowSymbol(name: symbol).foregroundStyle(Color.brand)
                Text(title)
                    .foregroundStyle(.primary)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if !typeSize.isAccessibilitySize {   // very large words need the room
                    Image(systemName: arrow).font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                }
            }
            .padding(.horizontal, Space.l)
            .padding(.vertical, Space.s)
            .frame(minHeight: 52)
            .contentShape(.rect)
        }
        .buttonStyle(.pressable)
    }
}

/// The line between two of them. It starts where the words do and ends before the edge, as in iOS's own lists.
struct CardRowDivider: View {
    @ScaledMetric private var symbolWidth = RowSymbol.width

    var body: some View { Divider().padding(.leading, Space.l + symbolWidth + Space.m).padding(.trailing, Space.l) }
}
