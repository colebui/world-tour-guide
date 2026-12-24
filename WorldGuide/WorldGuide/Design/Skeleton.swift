import SwiftUI

/// A soft highlight that passes over placeholders while something loads. Static under Reduce Motion.
private struct Shimmer: ViewModifier {
    @State private var phase: CGFloat = -1
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .overlay {
                if !reduceMotion {
                    GeometryReader { geo in
                        LinearGradient(colors: [.clear, .white.opacity(0.35), .clear],
                                       startPoint: .leading, endPoint: .trailing)
                            .frame(width: geo.size.width)
                            .offset(x: phase * geo.size.width)
                    }
                    .allowsHitTesting(false)
                }
            }
            .mask(content)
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
                    .fill(Color.fill)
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
            .fill(Color.fill)
            .shimmering()
            .accessibilityHidden(true)
    }
}
