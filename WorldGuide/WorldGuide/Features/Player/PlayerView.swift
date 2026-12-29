import AVKit
import SwiftUI

/// The full player: picture, scrubber, controls, and the text being read.
struct PlayerView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            if let guide = app.player.guide {
                ScrollView {
                    VStack(spacing: Space.xl) {
                        Artwork(guide: guide)
                        VStack(spacing: 4) {
                            Text(guide.place.name)
                                .font(.title2.bold())
                                .multilineTextAlignment(.center)
                                .accessibilityAddTraits(.isHeader)
                            PlaceMeta(place: guide.place, alignment: .center).font(.subheadline)
                        }
                        Scrubber()
                        Controls()
                        Extras(guide: guide)
                        Transcript(guide: guide)
                    }
                    .padding(.horizontal, Space.gutter)
                    .padding(.bottom, Space.xxl)
                    .frame(maxWidth: 560)
                    .frame(maxWidth: .infinity)
                }
                .scrollEdgeEffectStyle(.soft, for: .top)   // there's no title to protect, and a hard edge cuts the picture's shadow
                .toolbar { CloseButton() }
            }
        }
        .onChange(of: app.player.guide == nil) { _, isGone in if isGone { dismiss() } }
        .accessibilityIdentifier("player")
    }
}

private struct Artwork: View {
    let guide: Guide
    @Environment(AppModel.self) private var app
    @Environment(\.verticalSizeClass) private var height
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        PlaceImage(place: guide.place, photoURL: app.guides.photoURL(for: guide.place), isLarge: true)
            .aspectRatio(1.1, contentMode: .fit)
            .frame(maxWidth: height == .compact ? 154 : 352)   // leaves room for the controls below
            .clipShape(.rect(cornerRadius: Radius.sheet, style: .continuous))
            .shadow(color: .black.opacity(0.18), radius: 18, y: 10)
            .scaleEffect(app.player.status == .playing || reduceMotion ? 1 : 0.92)
            .animation(.appPop, value: app.player.status == .playing)
            .padding(.top, Space.s)
    }
}

// MARK: - Scrubber

private struct Scrubber: View {
    @Environment(AppModel.self) private var app
    /// Where the thumb is while it's being dragged. The narration moves there when let go.
    @State private var dragged: Double?

    var body: some View {
        let player = app.player
        let position = dragged ?? player.elapsed
        VStack(spacing: 6) {
            if player.canSeek {
                Slider(value: Binding { min(position, player.duration) } set: { dragged = $0 }, in: 0...player.duration) {
                    Text("Position")
                } onEditingChanged: { isDragging in
                    if !isDragging, let target = dragged {
                        Journey.log(.listenScrubbed)
                        player.seek(to: target)
                        dragged = nil
                    }
                }
                .accessibilityValue(time(position))
            } else {
                ProgressView(value: player.progress).padding(.vertical, 13).accessibilityLabel("Position")
            }
            HStack {
                Text(time(position))
                Spacer()
                if player.usesDeviceVoice {
                    Text(player.isVoiceMissing ? "Couldn’t read it aloud" : "Read by your \(UIDevice.current.model)")
                } else if player.duration > 0 {
                    Text("-" + time(max(player.duration - position, 0)))
                }
            }
            .font(.caption)
            .monospacedDigit()
            .foregroundStyle(.secondary)
            .accessibilityElement(children: .combine)
            .accessibilityHidden(player.canSeek)   // then the slider says it
        }
    }

    private func time(_ seconds: Double) -> String {
        Duration.seconds(seconds.isFinite ? seconds : 0).formatted(.time(pattern: .minuteSecond))
    }
}

// MARK: - Controls

private struct Controls: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let player = app.player
        HStack(spacing: Space.xxl) {
            Button { player.skip(-15) } label: { SkipIcon(symbol: "gobackward.15") }
                .disabled(!player.canSeek)
                .accessibilityLabel("Back 15 seconds")
            Button { player.toggle() } label: {
                PlayPauseIcon(status: player.status)
                    .font(.system(size: 34, weight: .semibold))
                    .foregroundStyle(.white)
                    .tint(.white)
                    .frame(width: 76, height: 76)
                    .background(Color.brandFill, in: .circle)
            }
            .accessibilityLabel(player.buttonLabel)
            .accessibilityIdentifier("playPause")
            .sensoryFeedback(.impact(weight: .light), trigger: player.status == .playing)
            Button { player.skip(15) } label: { SkipIcon(symbol: "goforward.15") }
                .disabled(!player.canSeek)
                .accessibilityLabel("Forward 15 seconds")
        }
        .buttonStyle(.pressable)
        .foregroundStyle(.primary)
    }
}

private struct SkipIcon: View {
    let symbol: String
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        Image(systemName: symbol)
            .font(.title)
            .opacity(isEnabled ? 1 : 0.3)
            .frame(minWidth: 52, minHeight: 52)
            .contentShape(.rect)
    }
}

private struct Extras: View {
    let guide: Guide
    @Environment(AppModel.self) private var app

    var body: some View {
        HStack {
            SpeedMenu()
            Spacer()
            RoutePicker().frame(width: 44, height: 44).accessibilityLabel("Play on another device")
            Spacer()
            Button { app.router.open(guide.place) } label: {
                Image(systemName: "text.book.closed").font(.title3).frame(width: 44, height: 44).contentShape(.rect)
            }
            .accessibilityLabel("Open guide")
        }
        .padding(.horizontal, Space.s)
    }
}

/// Changes the speed now and keeps it for next time.
private struct SpeedMenu: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        @Bindable var player = app.player
        Menu {
            Picker("Speed", selection: $player.speed) {
                ForEach(AppSettings.speeds, id: \.self) { Text(Self.label($0)).tag($0) }
            }
        } label: {
            Text(Self.label(player.speed)).font(.headline).monospacedDigit().frame(minWidth: 44, minHeight: 44)
        }
        .disabled(player.usesDeviceVoice)
        .onChange(of: player.speed) { _, speed in app.settings.narrationSpeed = speed }
        .accessibilityLabel("Speed, \(Self.label(player.speed))")
    }

    static func label(_ speed: Double) -> String { "\(speed.formatted(.number.precision(.fractionLength(0...2))))×" }
}

/// AirPlay, HomePod and headphones.
private struct RoutePicker: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView {
        let view = AVRoutePickerView()
        view.delegate = context.coordinator
        view.activeTintColor = .tintColor
        view.tintColor = .tintColor
        return view
    }

    func updateUIView(_ view: AVRoutePickerView, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator: NSObject, AVRoutePickerViewDelegate {
        func routePickerViewWillBeginPresentingRoutes(_ view: AVRoutePickerView) { Journey.log(.listenAirplayTapped) }
    }
}

// MARK: - Text

private struct Transcript: View {
    let guide: Guide

    var body: some View {
        if let text = guide.text, !text.chapters.isEmpty {
            VStack(alignment: .leading, spacing: Space.xl) {
                ForEach(Array(text.chapters.enumerated()), id: \.offset) { _, chapter in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(chapter.title).font(.headline).accessibilityAddTraits(.isHeader)
                        Text(chapter.body).lineSpacing(5).textSelection(.enabled)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Space.gutter)
            .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Radius.sheet, style: .continuous))
        }
    }
}
