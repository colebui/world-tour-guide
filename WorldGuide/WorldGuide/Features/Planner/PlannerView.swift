import SwiftUI

/// The trip planner: ask in your own words, get a plan made of real places, tap one to open its
/// guide, or save them all as a list.
struct PlannerView: View {
    /// A question to ask right away, for example from a list's "Plan a day with these".
    let prompt: String?
    @Environment(AppModel.self) private var app
    @State private var draft = ""
    @State private var hasAskedPrompt = false
    @FocusState private var isTyping: Bool

    private var planner: PlannerModel { app.planner }

    var body: some View {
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
        .defaultScrollAnchor(.bottom, for: .sizeChanges)
        .scrollDismissesKeyboard(.interactively)
        .safeAreaBar(edge: .bottom) { inputBar }
        .navigationTitle("Trip planner")
        .navigationSubtitle(app.discover.city ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("New plan", systemImage: "square.and.pencil") { withAnimation(.appMedium) { planner.reset() } }
                    .disabled(planner.messages.isEmpty)
            }
        }
        .animation(.appMedium, value: planner.messages.count)
        .task {
            // Real places to plan with. Usually Discover has them already and this returns at once.
            await app.discover.load(app.settings.interests)
            if let prompt, !hasAskedPrompt {
                hasAskedPrompt = true
                if planner.messages.last?.text != prompt { ask(prompt) }
            }
        }
        .accessibilityIdentifier("planner")
    }

    private func ask(_ question: String) {
        draft = ""
        planner.ask(question, about: app.plannerTrip())
    }

    private func failureRow(_ failure: PlannerFailure) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Space.m) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            Text(failure.message).font(.subheadline)
            Spacer(minLength: 0)
            if failure == .needsPlus {
                Button("See Plus") { app.router.sheet = .paywall }
            } else {
                Button("Try again") { planner.retry() }
            }
        }
        .buttonStyle(.bordered)
        .buttonBorderShape(.capsule)
        .padding(Space.m)
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Radius.medium, style: .continuous))
    }

    private var inputBar: some View {
        HStack(alignment: .bottom, spacing: Space.s) {
            TextField("Ask for a plan", text: $draft, axis: .vertical)
                .lineLimit(1...5)
                .focused($isTyping)
                .submitLabel(.send)
                .onSubmit { ask(draft) }
                .padding(.horizontal, Space.l)
                .padding(.vertical, 11)
                .accessibilityIdentifier("plannerInput")
            Button { planner.isReplying ? planner.stop() : ask(draft) } label: {
                Image(systemName: planner.isReplying ? "stop.fill" : "arrow.up")
                    .font(.headline)
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: 34, height: 34)
            }
            .buttonStyle(.borderedProminent)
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
                    .background(LinearGradient.brand, in: .rect(cornerRadius: Radius.medium, style: .continuous))
                    .padding(.bottom, Space.xs)
                Text(app.discover.cityName.map { "What's the plan in \($0)?" } ?? "What's the plan?")
                    .font(.title.bold())
                Text("Say how much time you have and what you're in the mood for. You'll get a route made of real places nearby.")
                    .foregroundStyle(.secondary)
            }
            VStack(spacing: 0) {
                ForEach(Array(PlannerModel.starters.enumerated()), id: \.offset) { index, starter in
                    if index > 0 { Divider().padding(.leading, 56) }
                    Button { onPick(starter.0) } label: {
                        HStack(spacing: Space.m) {
                            Image(systemName: starter.1).foregroundStyle(Color.brand).frame(width: 28)
                            Text(starter.0).foregroundStyle(.primary)
                            Spacer()
                            Image(systemName: "arrow.up.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                        }
                        .padding(.horizontal, Space.l)
                        .frame(minHeight: 52)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.pressable)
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
                .background(Color.brand, in: .rect(cornerRadius: Radius.card, style: .continuous))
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
        let name = app.discover.cityName.map { "\($0) plan" } ?? "My plan"
        let list = app.saved.createList(name: name, places: message.places)
        app.toasts.show("Saved to \(list.name)", symbol: "checkmark.circle.fill", actionTitle: "Show") { [router = app.router] in
            router.savedPath = [.list(list.id)]
            router.tab = .saved
        }
    }

    /// The planner writes light Markdown: bold names and times, and line breaks.
    private var formatted: AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: message.text, options: options)) ?? AttributedString(message.text)
    }
}

private struct StopCard: View {
    let place: Place
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            PlaceImage(place: place, photoURL: app.guides.photoURL(for: place), snapshotSize: CGSize(width: 150, height: 96))
                .frame(width: 150, height: 96)
                .clipShape(.rect(cornerRadius: Radius.medium, style: .continuous))
            Text(place.name).font(.subheadline.weight(.semibold)).lineLimit(2).multilineTextAlignment(.leading)
                .foregroundStyle(.primary)
        }
        .frame(width: 150, alignment: .leading)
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
