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
            try? await Task.sleep(for: .seconds(actionTitle == nil ? 2.2 : 4))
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
                .frame(minHeight: 46)
                .glassEffect(.regular.interactive(), in: .capsule)
                .padding(.horizontal, Space.gutter)
                .transition(.move(edge: .top).combined(with: .opacity))
                .id(toast.id)
            }
            Spacer(minLength: 0)
        }
        .padding(.top, Space.s)
    }
}
