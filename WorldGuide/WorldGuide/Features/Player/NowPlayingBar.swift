import SwiftUI

/// Sits above the tab bar while something is playing, like in Apple Music. Tap it for the player.
struct NowPlayingBar: View {
    @Environment(AppModel.self) private var app
    @Environment(\.tabViewBottomAccessoryPlacement) private var placement

    var body: some View {
        let player = app.player
        if let place = player.place {
            HStack(spacing: 0) {
                Button { app.router.sheet = .player } label: {
                    HStack(spacing: 10) {
                        PlaceImage(place: place, photoURL: app.guides.photoURL(for: place))
                            .frame(width: 32, height: 32)
                            .clipShape(.rect(cornerRadius: 8, style: .continuous))
                        VStack(alignment: .leading, spacing: 0) {
                            Text(place.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                            if placement != .inline { subtitle.font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityHint("Opens the player")
                .accessibilityIdentifier("nowPlaying")

                Button { player.toggle() } label: {
                    PlayPauseIcon(status: player.status).font(.title3).frame(width: 44, height: 44).contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(player.buttonLabel)
                if placement != .inline {
                    Button {
                        Journey.log(.listenStopped)
                        withAnimation(.appMedium) { player.stop() }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.footnote.weight(.bold))
                            .foregroundStyle(.secondary)
                            .frame(width: 44, height: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Stop and close")
                }
            }
            .padding(.leading, Space.m)
            .padding(.trailing, Space.xs)
        }
    }

    private var subtitle: Text {
        let player = app.player
        return switch player.status {
        case .loading: Text("Getting the narration ready")
        case .idle: Text("Narration")
        case .playing, .paused:
            if player.isVoiceMissing {
                Text("Couldn’t read it aloud")
            } else if player.isFinished {
                Text("Finished")
            } else if player.canSeek {
                Text("\(Duration.seconds(max(player.duration - player.elapsed, 0)).formatted(.time(pattern: .minuteSecond))) left")
            } else {
                Text(player.usesDeviceVoice ? "Read by your \(UIDevice.current.model)" : "Narration")
            }
        }
    }
}

/// Play, pause, or a spinner.
struct PlayPauseIcon: View {
    let status: NarrationPlayer.Status

    var body: some View {
        if status == .loading {
            ProgressView()
        } else {
            Image(systemName: status == .playing ? "pause.fill" : "play.fill")
                .contentTransition(.symbolEffect(.replace))
        }
    }
}
