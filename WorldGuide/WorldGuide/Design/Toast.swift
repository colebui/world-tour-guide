import SwiftUI

/// A short confirmation that slides in from the top, with one optional follow-up button.
struct Toast: Identifiable, Equatable {
    let id = UUID()
    let title: String
    let symbol: String
    var actionTitle: String?
    var action: (() -> Void)?

    static func == (a: Toast, b: Toast) -> Bool { a.id == b.id }
}

@Observable
final class ToastCenter {
    private(set) var current: Toast?
    @ObservationIgnored private var hideTask: Task<Void, Never>?

    func show(_ title: String, symbol: String, actionTitle: String? = nil, action: (() -> Void)? = nil) {
        let toast = Toast(title: title, symbol: symbol, actionTitle: actionTitle, action: action)
        withAnimation(.appMedium) { current = toast }
        AccessibilityNotification.Announcement(title).post()
        hideTask?.cancel()
        hideTask = Task {
            // With VoiceOver it takes longer to get to the button.
            let time = actionTitle == nil ? 2.2 : UIAccessibility.isVoiceOverRunning ? 12 : 4
            try? await Task.sleep(for: .seconds(time))
            guard !Task.isCancelled else { return }
            hide()
        }
    }

    func hide() {
        hideTask?.cancel()
        withAnimation(.appMedium) { current = nil }
    }
}

struct ToastOverlay: View {
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack {
            if let toast = app.toasts.current {
                HStack(spacing: Space.m) {
                    Label(toast.title, systemImage: toast.symbol)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(2)
                    if let title = toast.actionTitle {
                        Button(title) {
                            toast.action?()
                            app.toasts.hide()
                        }
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Color.brand)
                    }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, Space.s)
                .frame(minHeight: 46)
                .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 23))
                .padding(.horizontal, Space.gutter)
                .transition(.slideIn(from: .top, reduceMotion: reduceMotion))
                .id(toast.id)
            }
            Spacer(minLength: 0)
        }
        .padding(.top, isOverFilters ? 104 : 56)   // below the title bar and the map's buttons
    }

    /// On the map there's a row of chips under the buttons.
    private var isOverFilters: Bool { app.router.tab == .map && app.router.mapPath.isEmpty && app.map.route == nil }
}
