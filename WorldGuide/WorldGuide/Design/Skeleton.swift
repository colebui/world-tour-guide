import SwiftUI

/// Turns shapes into gray placeholders with a soft highlight that passes over them while something loads. Static under
/// Reduce Motion.
private struct Shimmer: ViewModifier {
    @State private var phase: CGFloat = -1
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .foregroundStyle(Color.fill)
            .overlay {
                if !reduceMotion {
                    GeometryReader { geo in
                        LinearGradient(colors: [.clear, Color(.systemBackground).opacity(0.35), .clear],
                                       startPoint: .leading, endPoint: .trailing)
                            .frame(width: geo.size.width)
                            .offset(x: phase * geo.size.width)
                    }
                    // Only this. The gray itself is see-through, so masked with its own shape hardly any of it is left.
                    .mask(content)
                    .allowsHitTesting(false)
                }
            }
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.linear(duration: 1.4).repeatForever(autoreverses: false)) { phase = 1.5 }
            }
    }
}

extension View {
    func shimmering() -> some View { modifier(Shimmer()) }
}

/// Grey lines standing in for text. The last line is shorter, like a real paragraph.
struct SkeletonText: View {
    var lines = 3
    var height: CGFloat = 13

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(0..<lines, id: \.self) { line in
                Capsule()
                    .frame(height: height)
                    .frame(maxWidth: .infinity)
                    .padding(.trailing, line == lines - 1 ? 110 : 0)
            }
        }
        .shimmering()
        .accessibilityElement()
        .accessibilityLabel("Loading")
    }
}

struct SkeletonBlock: View {
    var radius: CGFloat = Radius.card

    var body: some View {
        RoundedRectangle(cornerRadius: radius, style: .continuous)
            .shimmering()
            .accessibilityHidden(true)
    }
}
