import CoreLocation
import SwiftUI

/// First run: what the app does, why it asks for location, and what someone is into. Under a minute.
struct SetupView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var step = Step.welcome
    @State private var position = ScrollPosition(edge: .top)
    @State private var isReadingPolicy = false

    enum Step: Int, CaseIterable {
        case welcome, location, interests, walk

        var screen: Journey.Screen {
            switch self {
            case .welcome: .setupWelcome
            case .location: .setupLocation
            case .interests: .setupInterests
            case .walk: .setupWalk
            }
        }
    }

    var body: some View {
        ScrollView {
            Group {
                switch step {
                case .welcome: Welcome()
                case .location: LocationStep()
                case .interests: InterestsStep()
                case .walk: WalkStep()
                }
            }
            .padding(.horizontal, Space.xl)
            .padding(.top, 64)
            .padding(.bottom, Space.l)
            .frame(maxWidth: 560)
            .frame(maxWidth: .infinity)
            .id(step)
            .transition(reduceMotion ? .opacity : .push(from: .trailing))
        }
        .scrollPosition($position)
        .scrollBounceBehavior(.basedOnSize)
        .safeAreaInset(edge: .bottom, spacing: 0) { buttons }
        .background(Color(.systemBackground))
        .onChange(of: step, initial: true) { app.router.setupPage = step.screen }
        .onChange(of: app.here.authorization) { _, status in
            guard step == .location, status != .notDetermined else { return }
            Journey.log(.setupLocationAnswered, app.here.isAllowed ? .allowed : .denied)
            next()
        }
        .sheet(isPresented: $isReadingPolicy) {
            NavigationStack { LegalPage(document: .privacy).toolbar { CloseButton() } }.solidTitleBar()
        }
        .accessibilityElement(children: .contain)   // or every button in here would get this name
        .accessibilityIdentifier("setup")
    }

    private var buttons: some View {
        VStack(spacing: Space.m) {
            HStack(spacing: 7) {
                ForEach(Step.allCases, id: \.self) { dot in
                    Capsule()
                        .fill(dot == step ? Color.brand : Color.primary.opacity(0.25))
                        .frame(width: dot == step ? 20 : 7, height: 7)
                }
            }
            .accessibilityElement()
            .accessibilityLabel("Step \(step.rawValue + 1) of \(Step.allCases.count)")
            Button(action: primary) { Text(primaryTitle).font(.headline).frame(maxWidth: .infinity) }
                .mainButton()
                .buttonBorderShape(.capsule)
                .controlSize(.extraLarge)
                .accessibilityIdentifier("setupNext")
            // Always takes up its room, so the main button stays where it is from step to step.
            if step == .welcome {
                notice
            } else {
                Button { finish(.notNow) } label: { Text("Not now").frame(minWidth: 88, minHeight: 44).contentShape(.rect) }
                    .opacity(step == .walk ? 1 : 0)
                    .disabled(step != .walk)
                    .accessibilityHidden(step != .walk)
            }
        }
        .padding(.horizontal, Space.xl)
        .padding(.top, Space.m)
        .padding(.bottom, Space.s)
        .frame(maxWidth: 560)
        .frame(maxWidth: .infinity)
        .fadesPageBehind(Color(.systemBackground))
    }

    /// Nothing is sent before someone has seen this and has gone on (see `Journey`).
    private var notice: some View {
        Button { isReadingPolicy = true } label: {
            Text("World Guide notes which buttons you tap and when, but not who you are or which places you look at. \(Text("Privacy policy").foregroundStyle(Color.brand))")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(minHeight: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)   // or it leaves no room for the page
        .accessibilityIdentifier("setupNotice")
    }

    private var primaryTitle: String {
        switch step {
        case .welcome: "Get started"
        case .location, .interests: "Continue"   // Apple wants iOS itself to be the one that asks
        case .walk: "Set up Walk mode"
        }
    }

    private func primary() {
        switch step {
        case .welcome:
            Journey.log(.setupStarted)
            next()
        case .location:
            Journey.log(.setupLocationContinued)
            if app.here.authorization == .notDetermined { app.here.requestPermission() } else { next() }
        case .interests:
            Journey.log(.setupInterestsContinued, app.settings.interests.count)
            next()
        case .walk:
            finish(.walkMode)
            app.router.sheet = .nearbyAlerts
        }
    }

    private func next() {
        guard let following = Step(rawValue: step.rawValue + 1) else { return }
        withAnimation(.appSlow) {
            step = following
            position.scrollTo(edge: .top)   // or a long step hands its place in the page on to the next one
        }
    }

    private func finish(_ choice: Journey.Detail) {
        Journey.log(.setupFinished, choice)
        app.router.setupPage = nil
        app.settings.hasFinishedSetup = true
    }
}

// MARK: - Steps

private struct Welcome: View {
    var body: some View {
        VStack(alignment: .leading, spacing: Space.xxl) {
            VStack(alignment: .leading, spacing: Space.l) {
                BrandMark(size: 96)
                Text("Welcome to\nWorld Guide").font(.brand(.largeTitle)).accessibilityAddTraits(.isHeader)
            }
            VStack(alignment: .leading, spacing: Space.xl) {
                feature("headphones", "A guide in your ear", "Tap any place to hear its story, told like a local would.")
                feature("sparkles", "Days planned for you", "Say how much time you have and get a route of real places.")
                feature("flame.fill", "What’s hot right now", "See which places are taking off, and what’s on tonight.")
            }
        }
    }

    private func feature(_ symbol: String, _ title: String, _ detail: String) -> some View {
        HStack(alignment: .top, spacing: Space.l) {
            Image(systemName: symbol).font(.title).foregroundStyle(Color.brand).frame(width: 44)
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.headline)
                Text(detail).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// The big picture and two lines every other step starts with.
private struct StepHeader: View {
    let symbol: String
    let title: String
    let message: String

    var body: some View {
        VStack(alignment: .leading, spacing: Space.l) {
            Image(systemName: symbol)
                .font(.system(size: 60, weight: .semibold))
                .symbolRenderingMode(.palette)   // white in the circle, not a hole that's black in dark mode
                .foregroundStyle(.white, LinearGradient.brand)
                .frame(height: 80)
                .offset(x: -5)   // iOS leaves that much space around the circle, and then it isn't in line with the words
            Text(title).font(.brand(.largeTitle)).accessibilityAddTraits(.isHeader)
            Text(message).font(.title3).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct LocationStep: View {
    var body: some View {
        StepHeader(symbol: "location.circle.fill", title: "See what’s around you",
                   message: "World Guide uses your location to show places nearby and how to walk there. It’s rounded to about \(DistanceText.long(100)) before it’s used to look places up.")
    }
}

private struct InterestsStep: View {
    var body: some View {
        VStack(alignment: .leading, spacing: Space.xl) {
            StepHeader(symbol: "heart.circle.fill", title: "What are you into?",
                       message: "Pick a few. You can change them any time.")
            InterestChips()
        }
    }
}

private struct WalkStep: View {
    var body: some View {
        StepHeader(symbol: "figure.walk.circle.fill", title: "Never walk past something good",
                   message: "Turn on Walk mode and your iPhone taps you when you’re near a favorite, or somewhere worth stopping for.")
    }
}
