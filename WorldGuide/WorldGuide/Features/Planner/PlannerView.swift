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
    /// The page was moved since the last question, so it stays there.
    @State private var hasScrolled = false
    /// Only for points. With a question's id in here, the page would drift while its answer grows, so that goes through the reader.
    @State private var position = ScrollPosition()
    /// A line of the text field.
    @ScaledMetric private var line: CGFloat = 22
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    private var planner: PlannerModel { app.planner }

    var body: some View {
        ScrollViewReader { page in
            conversation
                .scrollPosition($position)
                // A new question goes up to the title, and its answer grows below it.
                .onChange(of: exchanges.last?.id) { _, question in
                    guard let question else { return }
                    hasScrolled = false
                    Task { withAnimation(.appMedium) { page.scrollTo(question, anchor: .top) } }   // once it's laid out
                }
                .onScrollPhaseChange { old, phase, scroll in
                    if phase == .interacting { hasScrolled = true }
                    // Let go of the question now. Otherwise iOS goes for it again when the answer comes, and a tap on the clock does nothing.
                    if old == .animating, phase == .idle, !hasScrolled { position.scrollTo(y: PageWindow(scroll.geometry).top) }
                    // A question sent while the page was still coasting. iOS doesn't move a page then.
                    if old == .decelerating, phase == .idle, !hasScrolled, let question = exchanges.last?.id {
                        withAnimation(.appMedium) { page.scrollTo(question, anchor: .top) }
                    }
                }
                .onScrollGeometryChange(for: PageWindow.self) { PageWindow($0) } action: { old, new in
                    // Turning the phone upright covers 34 points more, just after the width has changed. That's no keyboard.
                    if new.covered > old.covered + (hasScrolled ? 0 : 40), old.covered > 0, new.width == old.width {
                        // The keyboard came up. The line just above the text field stays there, like in Messages.
                        let target = min(new.top + new.covered - old.covered, new.end - new.height)
                        guard target > max(new.top, 0) else { return }
                        hasScrolled = true
                        withAnimation(.appMedium) { position.scrollTo(y: target) }
                    } else if !hasScrolled, old.covered == 0 || new.width != old.width || new.covered > old.covered,
                              let question = exchanges.last?.id {
                        // An old plan opens at its last question. Turning the phone moves the page, so the question goes back up.
                        page.scrollTo(question, anchor: .top)
                    }
                }
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom, spacing: 0) { inputBar.fadesPageBehind(Color(.systemBackground)) }
        .navigationTitle("Trip planner")
        .subtitle(planner.city ?? app.discover.city ?? "")
        .navigationBarTitleDisplayMode(.inline)
        // With Reduce Transparency on, iOS 26 leaves a blank bar where a hidden tab bar was.
        .toolbar(reduceTransparency ? .automatic : .hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("New plan", systemImage: "square.and.pencil") { isStartingOver = true }
                    .disabled(planner.messages.isEmpty)
                    .confirmationDialog("Start a new plan?", isPresented: $isStartingOver, titleVisibility: .visible) {
                        Button("Delete this plan", role: .destructive) {
                            Journey.log(.planRestarted)
                            withAnimation(.appMedium) { planner.reset(); position.scrollTo(edge: .top) }
                        }
                    } message: { Text("To keep its places, save them as a list first.") }
            }
        }
        .task(id: planner.isReplying) {   // a question that comes in during a reply waits for its end
            guard let prompt, !hasAskedPrompt, !planner.isReplying else { return }
            hasAskedPrompt = true
            if planner.messages.last(where: { $0.role == .user })?.text != prompt { ask(prompt) }
        }
        .onChange(of: planner.isReplying) { _, isReplying in
            guard !isReplying, planner.messages.last?.role == .assistant else { return }
            AccessibilityNotification.Announcement("The plan is ready").post()
        }
        .accessibilityElement(children: .contain)   // or everything in here would get this name
        .accessibilityIdentifier("planner")
    }

    private var conversation: some View {
        ScrollView {
            VStack(spacing: 0) {
                if planner.messages.isEmpty {
                    PlannerWelcome { ask($0) }.padding(.vertical, Space.l).transition(.opacity.animation(.appMedium))
                }
                ForEach(exchanges) { exchange in
                    let isLast = exchange.id == exchanges.last?.id
                    ZStack(alignment: .top) {
                        // The last question and its answer take up at least a page, so that it can go to the top right away.
                        if isLast { Color.clear.containerRelativeFrame(.vertical) }
                        VStack(alignment: .leading, spacing: Space.xl) {
                            MessageView(message: exchange.question)
                            if let answer = exchange.answer { MessageView(message: answer) }
                            else if isLast, planner.isReplying { ThinkingView() }
                            if isLast, let failure = planner.failure { failureRow(failure) }
                        }
                        .padding(.vertical, Space.l)
                        .fixedSize(horizontal: false, vertical: true)   // or a long answer is cut to fit that page
                    }
                }
            }
            .padding(.horizontal, Space.gutter)
            .frame(maxWidth: 720, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
    }

    /// A question and what came back.
    private struct Exchange: Identifiable {
        let question: PlannerModel.Message
        var answer: PlannerModel.Message?
        var id: UUID { question.id }
    }

    private var exchanges: [Exchange] {
        planner.messages.reduce(into: []) { list, message in
            if message.role == .user { list.append(Exchange(question: message)) }
            else if !list.isEmpty { list[list.count - 1].answer = message }
        }
    }

    private func ask(_ question: String) {
        guard !planner.isReplying else { return }   // what's typed stays for later
        draft = ""
        Task {   // a moment later, or the empty field stays two lines tall
            UIApplication.shared.closeKeyboard()   // room for the plan
            app.askPlanner(question)
        }
    }

    private func failureRow(_ failure: PlannerFailure) -> some View {
        VStack(alignment: .leading, spacing: Space.m) {
            Label(failure.message, systemImage: "exclamationmark.triangle.fill").font(.subheadline)
            Group {
                if failure == .needsPlus {
                    Button("See World Guide Plus") { app.router.sheet = .paywall }
                } else if failure == .limited(.monthly) {
                    Button("See your tokens") { app.router.sheet = .tokens }
                } else {
                    Button("Try again") {
                        Journey.log(.planRetried)
                        planner.retry()
                    }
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
        let height = max(line + 22, 54)
        let isReady = planner.isReplying || !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return HStack(alignment: .bottom, spacing: 0) {
            // iOS's own color for a hint is hard to read on glass.
            TextField("Ask for a plan", text: $draft, prompt: Text("Ask for a plan").foregroundStyle(Color.secondary), axis: .vertical)
                .lineLimit(1...5)
                .submitLabel(.send)
                .onSubmit { ask(draft) }
                .onChange(of: draft) { before, text in
                    if before.isEmpty { Journey.log(.planTyped) }
                    // In a field with several lines the Return key adds a line. At the end it sends.
                    guard let end = text.firstIndex(of: "\n"), end == text.index(before: text.endIndex) else { return }
                    draft.removeLast()
                    ask(draft)
                }
                .padding(.leading, Space.l)
                .padding(.vertical, (height - line) / 2)   // so its last line is level with the button
                .accessibilityIdentifier("plannerInput")
            Button {
                guard planner.isReplying else { return ask(draft) }
                Journey.log(.planStopped)
                planner.stop()
            } label: {
                Image(systemName: planner.isReplying ? "stop.fill" : "arrow.up")
                    .font(.system(size: 17, weight: .semibold))
                    .contentTransition(.symbolEffect(.replace))
                    .foregroundStyle(isReady ? Color.white : Color.secondary)
                    .frame(width: 44, height: 44)
                    .background(isReady ? Color.brandFill : Color.fill, in: .circle)
                    .contentShape(.circle)
                    .animation(.appMedium, value: isReady)
            }
            .buttonStyle(.pressable)
            .disabled(!isReady)
            .frame(width: 54, height: height)
            .accessibilityLabel(planner.isReplying ? "Stop" : "Send")
        }
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 27))
        .padding(.horizontal, Space.l)
        .padding(.bottom, Space.s)
    }
}

extension UIApplication {
    /// For the planner's field. The router needs this too, and can't reach a page's FocusState.
    func closeKeyboard() { sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }
}

/// The part of the conversation in view, and how much the text field and the keyboard cover below it.
private struct PageWindow: Equatable {
    let width, top, height, covered, end: CGFloat

    init(_ page: ScrollGeometry) {
        width = page.containerSize.width
        top = page.contentOffset.y + page.contentInsets.top
        height = page.containerSize.height
        covered = page.contentInsets.top > 0 ? page.contentInsets.bottom : 0   // 0 until the bars are in place
        end = page.contentSize.height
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
                Text(app.discover.cityName.map { "What’s the plan in \($0)?" } ?? "What’s the plan?")
                    .font(.title.bold())
                Text("Say how much time you have and what you’re in the mood for. You’ll get a route made of real places nearby.")
                    .foregroundStyle(.secondary)
            }
            VStack(spacing: 0) {
                ForEach(Array(PlannerModel.starters.enumerated()), id: \.offset) { index, starter in
                    if index > 0 { CardRowDivider() }
                    CardRow(title: starter.0, symbol: starter.1, arrow: "arrow.up.right") {
                        Journey.log(.planStarterPicked, index + 1)
                        onPick(starter.0)
                    }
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
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if message.role == .user {
            Text(message.text)
                .lineLimit(typeSize.isAccessibilitySize ? 4 : 12)   // room for the answer
                .foregroundStyle(.white)
                .padding(.horizontal, Space.l)
                .padding(.vertical, 10)
                .background(Color.brandFill, in: .rect(cornerRadius: Radius.card, style: .continuous))
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.leading, 48)
        } else {
            VStack(alignment: .leading, spacing: Space.l) {
                PlanText(text: message.text)
                if !message.places.isEmpty { stops }
            }
            .transition(.opacity.animation(.appMedium))   // only the fade: a page whose height is still growing can't go to a new question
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
            ButtonRow {
                if message.places.count > 1 {
                    // How many, because the plan can also name places the app doesn't know.
                    Button("Save \(message.places.count) places", systemImage: "text.badge.plus", action: save)
                        .accessibilityIdentifier("savePlan")
                }
                ShareLink(item: message.text.replacing("**", with: "")) { Label("Share", systemImage: "square.and.arrow.up") }
                    .onTap(log: .planShared)
            }
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .font(.subheadline.weight(.semibold))
        }
    }

    private func save() {
        Journey.log(.planSaved)
        let city = app.planner.city?.split(separator: ",").first
        let name = city.map { "\($0) plan" } ?? "My plan"
        let list = app.saved.createList(name: name, places: message.places)
        app.toasts.show("Saved to \(list.name)", symbol: "checkmark.circle.fill", actionTitle: "Show") { [router = app.router] in
            router.showList(list.id)
        }
    }
}

/// A reply. Every line is a view of its own, so that what comes after a dot stays next to it when it takes several
/// lines. It also means that only the last line is drawn again while the rest is still coming in.
private struct PlanText: View {
    let text: String

    var body: some View {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                if line.isEmpty { Color.clear.frame(height: 4) } else { PlanLine(text: line) }
            }
        }
    }
}

private struct PlanLine: View {
    let text: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            if text.hasPrefix("•") { Text("•").accessibilityHidden(true) }
            Text(formatted)
                .lineSpacing(3)
                .textSelection(.enabled)
        }
    }

    /// The planner writes light Markdown: bold names and times. A link would be one nobody has checked, so it's shown
    /// as plain text.
    private var formatted: AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var text = (try? AttributedString(markdown: finished, options: options)) ?? AttributedString(finished)
        text.link = nil
        return text
    }

    /// The words so far. A bold name that has begun and not ended yet would show its stars until it does.
    private var finished: String {
        var text = String(text.drop { "• ".contains($0) })
        if text.hasSuffix("*"), !text.hasSuffix("**") { text.removeLast() }   // half a mark
        guard text.components(separatedBy: "**").count.isMultiple(of: 2) else { return text }
        return text.hasSuffix("**") ? String(text.dropLast(2)) : text + "**"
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
            Text(place.name).font(.subheadline.weight(.semibold)).lineLimit(2, reservesSpace: true).multilineTextAlignment(.leading)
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
