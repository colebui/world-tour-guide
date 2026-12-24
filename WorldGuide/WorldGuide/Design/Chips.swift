import SwiftUI

/// A capsule that turns on and off. `fill` goes behind white text when it's on. `onGlass` is for
/// chips floating over the map.
struct FilterChip: View {
    let title: String
    let symbol: String
    let isOn: Bool
    var fill: Color = .brandFill
    var onGlass = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
                .labelStyle(ChipLabelStyle())
                .foregroundStyle(isOn ? AnyShapeStyle(.white) : AnyShapeStyle(.primary))
                .padding(.horizontal, 12)
                .padding(.vertical, Space.s)   // for very large text, which is taller than that
                .frame(minHeight: 38)
                .modifier(ChipSurface(isOn: isOn, fill: fill, onGlass: onGlass))
                .frame(minHeight: 44)   // as tall as a finger needs
                .contentShape(.rect)
        }
        .buttonStyle(.pressable)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

private struct ChipLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 6) {
            configuration.icon.font(.footnote.weight(.semibold))
            configuration.title.font(.subheadline.weight(.semibold)).lineLimit(1)
        }
    }
}

private struct ChipSurface: ViewModifier {
    let isOn: Bool
    let fill: Color
    let onGlass: Bool

    func body(content: Content) -> some View {
        if onGlass {
            content.glassEffect(isOn ? .regular.tint(fill).interactive() : .regular.interactive(), in: .capsule)
        } else {
            content.background(isOn ? fill : Color.fill, in: .capsule)
        }
    }
}

/// Chips that wrap onto as many lines as they need.
struct WrappingLayout: Layout {
    var spacing: CGFloat = Space.s
    var lineSpacing: CGFloat = Space.xs

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = rows(for: subviews, width: proposal.width ?? .infinity)
        return CGSize(width: proposal.width ?? rows.map(\.width).max() ?? 0,
                      height: rows.map(\.height).reduce(0, +) + lineSpacing * CGFloat(max(rows.count - 1, 0)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in rows(for: subviews, width: bounds.width) {
            var x = bounds.minX
            for index in row.indices {
                let size = subviews[index].sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
                subviews[index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += row.height + lineSpacing
        }
    }

    private struct Row { var indices: [Int] = []; var width: CGFloat = 0; var height: CGFloat = 0 }

    private func rows(for subviews: Subviews, width: CGFloat) -> [Row] {
        var rows = [Row()]
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(ProposedViewSize(width: width, height: nil))
            let needed = rows[rows.count - 1].width + (rows[rows.count - 1].indices.isEmpty ? 0 : spacing) + size.width
            if needed > width, !rows[rows.count - 1].indices.isEmpty { rows.append(Row()) }
            let isFirst = rows[rows.count - 1].indices.isEmpty
            rows[rows.count - 1].indices.append(index)
            rows[rows.count - 1].width += (isFirst ? 0 : spacing) + size.width
            rows[rows.count - 1].height = max(rows[rows.count - 1].height, size.height)
        }
        return rows
    }
}
