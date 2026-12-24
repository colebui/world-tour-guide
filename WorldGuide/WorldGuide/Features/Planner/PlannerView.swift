import SwiftUI

/// The trip planner: ask in your own words, get a plan made of real places, tap one to open its
/// guide, or save them all as a list.
struct PlannerView: View {
    /// A question to ask right away, for example from a list's "Plan a day with these".
    let prompt: String?
    @Environment(AppModel.self) private var app
    @State private var draft = ""
    @State private var hasAskedPrompt = false
    @State private var isStartingOver = false
    /// Someone moved the page since the last question, so it stays where they put it.
    @State private var hasScrolled = false
    @FocusState private var isTyping: Bool
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    private var planner: PlannerModel { app.planner }

    var body: some View {
        ScrollViewReader { page in
            conversation
                .defaultScrollAnchor(isTyping ? .bottom : nil, for: .sizeChanges)   // the keyboard pushes the text up
                .scrollEdgeEffectStyle(.hard, for: .top)   // very large words show through the soft one
                // The last question moves up to the top, and its answer grows below it.
                .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { _, _ in
                    guard !hasScrolled, let question = planner.messages.last(where: { $0.role == .user }) else { return }
                    withAnimation(.appMedium) { page.scrollTo(question.id, anchor: UnitPoint(x: 0.5, y: 0.02)) }
                }
                .onScrollPhaseChange { _, phase in if phase == .interacting { hasScrolled = true } }
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaBar(edge: .bottom) { inputBar }
        .navigationTitle("Trip planner")
        .navigationSubtitle(planner.city ?? app.discover.city ?? "")
        .navigationBarTitleDisplayMode(.inline)
        // With Reduce Transparency on, iOS 26 leaves a blank bar where a hidden tab bar was.
        .toolbar(reduceTransparency ? .automatic : .hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("New plan", systemImage: "square.and.pencil") { isStartingOver = true }
                    .disabled(planner.messages.isEmpty)
                    .confirmationDialog("Start a new plan?", isPresented: $isStartingOver, titleVisibility: .visible) {
                        Button("Delete this plan", role: .destructive) { withAnimation(.appMedium) { planner.reset() } }
                    } message: { Text("To keep its places, save them as a list first.") }
            }
        }
        .animation(.appMedium, value: planner.messages.count)
        .task(id: planner.isReplying) {   // a question that comes in during a reply waits for its end
            guard let prompt, !hasAskedPrompt, !planner.isReplying else { return }
            hasAskedPrompt = true
            if planner.messages.last(where: { $0.role == .user })?.text != prompt { ask(prompt) }
        }
        .onChange(of: planner.isReplying) { _, isReplying in
            guard !isReplying, planner.messages.last?.role == .assistant else { return }
            AccessibilityNotification.Announcement("The plan is ready").post()
        }
        .accessibilityIdentifier("planner")
    }

    private var conversation: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Space.xl) {
                if planner.messages.isEmpty {
                    PlannerWelcome { ask($0) }
                }
                ForEach(planner.messages) { message in
                    MessageView(message: message)
                }
                if planner.isReplying, planner.messages.last?.role == .user { ThinkingView() }
                if let failure = planner.failure { failureRow(failure) }
            }
            .padding(.horizontal, Space.gutter)
            .padding(.vertical, Space.l)
            .frame(maxWidth: 720)
            .frame(maxWidth: .infinity)
        }
    }

    private func ask(_ question: String) {
        guard !planner.isReplying else { return }   // what's typed stays for later
        draft = ""
        isTyping = false   // room for the plan
        hasScrolled = false
        app.askPlanner(question)
    }

    private func failureRow(_ failure: PlannerFailure) -> some View {
        VStack(alignment: .leading, spacing: Space.m) {
            Label(failure.message, systemImage: "exclamationmark.triangle.fill").font(.subheadline)
            Group {
                if failure == .needsPlus {
                    Button("See World Guide Plus") { app.router.sheet = .paywall }
                } else {
                    Button("Try again") { planner.retry() }
                }
            }
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
        }
        .padding(Space.l)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Radius.medium, style: .continuous))
    }

    private var inputBar: some View {
        HStack(alignment: .bottom, spacing: Space.s) {
            TextField("Ask for a plan", text: $draft, axis: .vertical)
                .lineLimit(1...5)
                .focused($isTyping)
                .submitLabel(.send)
                .onSubmit { ask(draft) }
                .onChange(of: draft) { _, text in
                    // In a field with several lines the Return key adds a line. At the end it sends.
                    guard let end = text.firstIndex(of: "\n"), end == text.index(before: text.endIndex) else { return }
                    draft.removeLast()
                    ask(draft)
                }
                .padding(.leading, Space.l)
                .padding(.vertical, 11)
                .accessibilityIdentifier("plannerInput")
            Button { planner.isReplying ? planner.stop() : ask(draft) } label: {
                Image(systemName: planner.isReplying ? "stop.fill" : "arrow.up")
                    .font(.headline)
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: 34, height: 34)
            }
            .mainButton()
            .buttonBorderShape(.circle)
            .controlSize(.small)
            .disabled(!planner.isReplying && draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .padding(5)
            .accessibilityLabel(planner.isReplying ? "Stop" : "Send")
        }
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 24))
        .padding(.horizontal, Space.l)
        .padding(.bottom, Space.s)
    }
}

// MARK: - Before the first question

private struct PlannerWelcome: View {
    let onPick: (String) -> Void
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xl) {
            VStack(alignment: .leading, spacing: Space.s) {
                Image(systemName: "sparkles")
                    .font(.title.weight(.semibold))
                    .foregroundStyle(.white)
                    .frame(width: 60, height: 60)
                    .background(LinearGradient.brandFill, in: .rect(cornerRadius: Radius.medium, style: .continuous))
                    .padding(.bottom, Space.xs)
                Text(app.discover.cityName.map { "What's the plan in \($0)?" } ?? "What's the plan?")
                    .font(.title.bold())
                Text("Say how much time you have and what you're in the mood for. You'll get a route made of real places nearby.")
                    .foregroundStyle(.secondary)
            }
            VStack(spacing: 0) {
                ForEach(Array(PlannerModel.starters.enumerated()), id: \.offset) { index, starter in
                    if index > 0 { CardRowDivider() }
                    CardRow(title: starter.0, symbol: starter.1, arrow: "arrow.up.right") { onPick(starter.0) }
                }
            }
            .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Radius.card, style: .continuous))
        }
    }
}

// MARK: - Messages

private struct MessageView: View {
    let message: PlannerModel.Message
    @Environment(AppModel.self) private var app

    var body: some View {
        if message.role == .user {
            Text(message.text)
                .foregroundStyle(.white)
                .padding(.horizontal, Space.l)
                .padding(.vertical, 10)
                .background(Color.brandFill, in: .rect(cornerRadius: Radius.card, style: .continuous))
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.leading, 48)
        } else {
            VStack(alignment: .leading, spacing: Space.l) {
                Text(formatted)
                    .lineSpacing(3)
                    .textSelection(.enabled)
                if !message.places.isEmpty { stops }
            }
            .transition(.opacity)
        }
    }

    /// The places in the plan, as pictures that open their guides.
    private var stops: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            ScrollView(.horizontal) {
                LazyHStack(alignment: .top, spacing: Space.m) {
                    ForEach(message.places) { place in
                        PlaceLink(place: place, group: "plan-\(message.id)") { StopCard(place: place) }
                    }
                }
                .scrollTargetLayout()
            }
            .scrollIndicators(.hidden)
            .scrollTargetBehavior(.viewAligned)
            .contentMargins(.horizontal, Space.gutter, for: .scrollContent)
            .padding(.horizontal, -Space.gutter)
            if message.places.count > 1 {
                Button("Save as a list", systemImage: "text.badge.plus", action: save)
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .font(.subheadline.weight(.semibold))
            }
        }
    }

    private func save() {
        let city = app.planner.city?.split(separator: ",").first
        let name = city.map { "\($0) plan" } ?? "My plan"
        let list = app.saved.createList(name: name, places: message.places)
        app.toasts.show("Saved to \(list.name)", symbol: "checkmark.circle.fill", actionTitle: "Show") { [router = app.router] in
            router.savedPath = [.list(list.id)]
            router.tab = .saved
        }
    }

    /// The planner writes light Markdown: bold names and times, and line breaks. A link would be one
    /// nobody has checked, so it's shown as plain text.
    private var formatted: AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var text = (try? AttributedString(markdown: message.text, options: options)) ?? AttributedString(message.text)
        text.link = nil
        return text
    }
}

private struct StopCard: View {
    let place: Place
    @ScaledMetric(relativeTo: .subheadline) private var scaledWidth: CGFloat = 150
    @Environment(AppModel.self) private var app

    var body: some View {
        let width = min(scaledWidth, 260)
        VStack(alignment: .leading, spacing: 6) {
            PlaceImage(place: place, photoURL: app.guides.photoURL(for: place))
                .frame(width: width, height: width * 0.64)
                .clipShape(.rect(cornerRadius: Radius.medium, style: .continuous))
            Text(place.name).font(.subheadline.weight(.semibold)).lineLimit(2).multilineTextAlignment(.leading)
                .foregroundStyle(.primary)
        }
        .frame(width: width, alignment: .leading)
        .contentShape(.rect)
    }
}

private struct ThinkingView: View {
    var body: some View {
        Label("Planning", systemImage: "sparkles")
            .foregroundStyle(.secondary)
            .symbolEffect(.pulse)
    }
}
