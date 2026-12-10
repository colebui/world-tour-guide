import SwiftUI

/// The AI trip planner (a World Guide Plus feature, also open during the free trial). The traveler
/// asks for a plan in their own words; replies stream in and are built from the real places Explore
/// loaded for this city. The backend (itineraryChat) enforces the trial, paywall and daily cap.
struct ItineraryChatView: View {
    @ObservedObject var chat: ItineraryChatModel
    @ObservedObject var suggestions: SuggestionsModel
    /// Pins on the map right now; added to the planner's context after the suggestions.
    let nearby: [Place]

    @EnvironmentObject var auth: AuthService
    @EnvironmentObject var subs: SubscriptionService
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var draft = ""
    @FocusState private var inputFocused: Bool

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        if chat.messages.isEmpty {
                            welcome
                        }
                        ForEach(chat.messages) { message in
                            ChatBubble(message: message)
                                .id(message.id)
                                .transition(reduceMotion ? .opacity : .opacity.combined(with: .move(edge: .bottom)))
                        }
                        if chat.isResponding, chat.messages.last?.role == .user {
                            TypingIndicator().id("typing").transition(.opacity)
                        }
                        if let error = chat.errorText {
                            errorRow(error).id("error")
                        }
                        Color.clear.frame(height: 1).id("bottom")
                    }
                    .padding(16)
                    .animation(reduceMotion ? nil : .smooth(duration: 0.3), value: chat.messages.count)
                }
                .scrollDismissesKeyboard(.interactively)
                .background(Color(.systemGroupedBackground))
                .onChange(of: chat.messages.last?.text) { _, _ in
                    withAnimation(reduceMotion ? nil : .smooth(duration: 0.2)) { proxy.scrollTo("bottom", anchor: .bottom) }
                }
                .onChange(of: chat.messages.count) { _, _ in
                    withAnimation(reduceMotion ? nil : .smooth) { proxy.scrollTo("bottom", anchor: .bottom) }
                }
            }
            .safeAreaInset(edge: .bottom) { inputBar }
            .navigationTitle("Trip planner")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Close") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        withAnimation(.smooth) { chat.reset() }
                    } label: {
                        Image(systemName: "square.and.pencil")
                    }
                    .disabled(chat.messages.isEmpty)
                    .accessibilityLabel("New plan")
                }
            }
            .sheet(isPresented: $chat.showPaywall) {
                PaywallView().environmentObject(subs)
            }
        }
        .tint(Color.brand)
    }

    // MARK: - Empty state

    private var welcome: some View {
        VStack(alignment: .leading, spacing: 16) {
            Image(systemName: "sparkles")
                .font(.system(size: 26, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 56, height: 56)
                .background(Color.brandGradient, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            VStack(alignment: .leading, spacing: 6) {
                Text(suggestions.cityName.map { "What's the plan in \($0)?" } ?? "What's the plan?")
                    .font(.title2.bold())
                Text("Tell me how much time you have and what you're in the mood for. I'll put together a route using real places nearby.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            if !auth.isSubscribed, let days = auth.freeDaysLeft, days > 0 {
                Label("Plus feature, included in your free trial", systemImage: "gift.fill")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Color.brand)
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(Color.brand.opacity(0.12), in: Capsule())
            }
            VStack(alignment: .leading, spacing: 8) {
                ForEach(ItineraryChatModel.starters, id: \.self) { starter in
                    Button { send(starter) } label: {
                        HStack {
                            Text(starter).font(.subheadline.weight(.medium))
                            Spacer()
                            Image(systemName: "arrow.up.right").font(.footnote.weight(.semibold))
                        }
                        .padding(.horizontal, 16)
                        .frame(minHeight: 48)
                        .background(Color(.secondarySystemGroupedBackground),
                                    in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    .buttonStyle(PressScaleStyle())
                    .foregroundStyle(.primary)
                }
            }
            if !suggestions.selected.isEmpty {
                Text("Planning for: \(suggestions.selected.map(\.label).joined(separator: ", ")). Change this in Explore.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.top, 8)
    }

    private func errorRow(_ text: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            Text(text).font(.subheadline)
            Spacer()
            if chat.showPaywall == false, chat.messages.last?.role == .user {
                Button("Retry") { chat.retry() }
                    .font(.subheadline.weight(.semibold))
            }
        }
        .padding(14)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    // MARK: - Input

    private var inputBar: some View {
        HStack(alignment: .bottom, spacing: 10) {
            TextField("Ask for a plan…", text: $draft, axis: .vertical)
                .lineLimit(1...5)
                .focused($inputFocused)
                .submitLabel(.send)
                .onSubmit { send(draft) }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            Button {
                if chat.isResponding { chat.stop() } else { send(draft) }
            } label: {
                Image(systemName: chat.isResponding ? "stop.circle.fill" : "arrow.up.circle.fill")
                    .font(.system(size: 34))
                    .symbolRenderingMode(.hierarchical)
                    .contentTransition(.symbolEffect(.replace))
            }
            .disabled(!chat.isResponding && draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel(chat.isResponding ? "Stop" : "Send")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.bar)
    }

    private func send(_ text: String) {
        let context = ItineraryChatService.Context(
            city: suggestions.cityWithContext,
            interests: suggestions.selected,
            places: plannerPlaces
        )
        chat.send(text, context: context)
        draft = ""
    }

    /// Suggestions first (they carry ratings), then map pins that aren't already in there.
    private var plannerPlaces: [Suggestion] {
        let fromExplore = suggestions.allSuggestions
        let known = Set(fromExplore.map(\.id))
        let fromMap = nearby.filter { !known.contains($0.id) && !$0.isArea }.map {
            Suggestion(place: $0, rating: nil, ratingCount: nil, kindLabel: nil)
        }
        return Array((fromExplore + fromMap).prefix(40))
    }
}

// MARK: - Bubbles

private struct ChatBubble: View {
    let message: ItineraryChatModel.Message

    var body: some View {
        HStack {
            if message.role == .user { Spacer(minLength: 48) }
            Text(rendered)
                .font(.body)
                .textSelection(.enabled)
                .foregroundStyle(message.role == .user ? .white : .primary)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(background, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .contextMenu {
                    Button {
                        UIPasteboard.general.string = message.text
                    } label: {
                        Label("Copy", systemImage: "doc.on.doc")
                    }
                }
            if message.role == .assistant { Spacer(minLength: 24) }
        }
    }

    private var background: AnyShapeStyle {
        message.role == .user ? AnyShapeStyle(Color.brand) : AnyShapeStyle(Color(.secondarySystemGroupedBackground))
    }

    /// Bold and italics from the planner's light markdown; line breaks kept. Falls back to plain
    /// text while a `**` is still half-streamed.
    private var rendered: AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: message.text, options: options)) ?? AttributedString(message.text)
    }
}

/// Three dots that pulse while the planner thinks. Static text under Reduce Motion.
private struct TypingIndicator: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 5) {
            if reduceMotion {
                Text("Planning…").font(.subheadline).foregroundStyle(.secondary)
            } else {
                TimelineView(.animation) { context in
                    let t = context.date.timeIntervalSinceReferenceDate
                    HStack(spacing: 5) {
                        ForEach(0..<3, id: \.self) { i in
                            Circle()
                                .fill(Color.secondary)
                                .frame(width: 7, height: 7)
                                .opacity(0.35 + 0.65 * max(0, sin((t * 4) - Double(i) * 0.7)))
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .accessibilityLabel("Planning")
    }
}
