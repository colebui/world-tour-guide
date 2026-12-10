import SwiftUI
import CoreLocation

/// The Explore tab: suggestions for the city you're in (or the city you searched), one row per
/// interest you pick, plus the AI trip planner and the pins currently on the map.
struct ExploreView: View {
    @ObservedObject var vm: MapViewModel
    @ObservedObject var suggestions: SuggestionsModel
    @EnvironmentObject var auth: AuthService
    @EnvironmentObject var subs: SubscriptionService
    /// Opens a place's guide (switches the sheet to the Guide tab).
    var onOpen: (Place) -> Void

    @State private var showPlanner = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                header
                plannerCard
                interestPicker

                if suggestions.center == nil {
                    ContentUnavailableView("Where are you exploring?",
                                           systemImage: "location.magnifyingglass",
                                           description: Text("Allow location access, or search for a city on the map, to see suggestions."))
                } else if suggestions.selected.isEmpty {
                    Text("Pick a few interests above to see suggestions.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 16)
                } else {
                    ForEach(suggestions.selected) { interest in
                        SuggestionRow(interest: interest,
                                      state: suggestions.rows[interest] ?? .loading,
                                      userLocation: vm.userLocation,
                                      onOpen: onOpen,
                                      onRetry: { suggestions.retry(interest) })
                            .transition(reduceMotion ? .opacity : .opacity.combined(with: .move(edge: .bottom)))
                    }
                }

                onTheMap
            }
            .padding(.vertical, 16)
        }
        .background(Color(.systemGroupedBackground))
        .animation(reduceMotion ? nil : .smooth(duration: 0.35), value: suggestions.selected)
        .task { await suggestions.load(suggestions.selected) }
        .sheet(isPresented: $showPlanner) {
            ItineraryChatView(chat: vm.chat, suggestions: suggestions, nearby: vm.places)
                .environmentObject(auth)
                .environmentObject(subs)
        }
    }

    // MARK: - Header

    private var header: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 2) {
                Text(suggestions.isRemote ? "PLANNING A TRIP TO" : "YOU'RE IN")
                    .font(.footnote.weight(.semibold))
                    .tracking(0.6)
                    .foregroundStyle(.secondary)
                Text(suggestions.cityName ?? (suggestions.center == nil ? "Explore" : "Nearby"))
                    .font(.title2.bold())
                    .contentTransition(.opacity)
                    .animation(.smooth, value: suggestions.cityName)
            }
            Spacer()
            if suggestions.isRemote, let me = vm.userLocation {
                Button {
                    suggestions.setCenter(me, remote: false, force: true)
                } label: {
                    Label("My location", systemImage: "location.fill")
                        .font(.subheadline.weight(.semibold))
                        .padding(.horizontal, 12).padding(.vertical, 7)
                        .background(Color(.tertiarySystemFill), in: Capsule())
                }
                .buttonStyle(PressScaleStyle())
                .foregroundStyle(Color.brand)
            }
        }
        .padding(.horizontal, 16)
    }

    // MARK: - AI planner card (premium)

    /// Free trial users get the planner too (the server's daily chat cap applies); once the trial
    /// is used up the card opens the paywall instead.
    private var plannerLocked: Bool { !auth.isSubscribed && auth.freeDaysLeft == 0 }

    private var plannerCard: some View {
        Button {
            if plannerLocked { vm.showPaywall = true } else { showPlanner = true }
        } label: {
            HStack(alignment: .top, spacing: 14) {
                Image(systemName: plannerLocked ? "lock.fill" : "sparkles")
                    .font(.title2.weight(.semibold))
                    .frame(width: 44, height: 44)
                    .background(.white.opacity(0.18), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Text("Plan my day with AI").font(.headline)
                        Text("PLUS")
                            .font(.caption2.weight(.bold))
                            .tracking(0.6)
                            .padding(.horizontal, 7).padding(.vertical, 3)
                            .background(.white.opacity(0.22), in: Capsule())
                    }
                    Text(plannerSubtitle)
                        .font(.subheadline)
                        .opacity(0.9)
                        .multilineTextAlignment(.leading)
                    if !auth.isSubscribed, let days = auth.freeDaysLeft, days > 0 {
                        Text("Included in your free trial")
                            .font(.footnote.weight(.semibold))
                            .opacity(0.85)
                            .padding(.top, 2)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.bold))
                    .opacity(0.7)
                    .padding(.top, 4)
            }
            .foregroundStyle(.white)
            .padding(18)
            .background(Color.brandGradient, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .shadow(color: Color.brand.opacity(0.25), radius: 14, y: 8)
        }
        .buttonStyle(PressScaleStyle())
        .padding(.horizontal, 16)
        .accessibilityHint(plannerLocked ? "Opens World Guide Plus" : "Opens the AI trip planner")
    }

    private var plannerSubtitle: String {
        if plannerLocked { return "Unlock the trip planner with World Guide Plus." }
        let place = suggestions.cityName.map { " in \($0)" } ?? ""
        return "Say how long you have and what you're in the mood for. Get a route of real places\(place)."
    }

    // MARK: - Interests

    private var interestPicker: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("I'M INTO")
                .font(.footnote.weight(.semibold))
                .tracking(0.6)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 16)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(Interest.allCases) { interest in
                        InterestChip(interest: interest, isOn: suggestions.isSelected(interest)) {
                            withAnimation(reduceMotion ? nil : .spring(duration: 0.35, bounce: 0.3)) {
                                suggestions.toggle(interest)
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
            }
        }
    }

    // MARK: - Pins on the map (the old Explore list)

    @ViewBuilder
    private var onTheMap: some View {
        if !vm.places.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                Text("On the map now")
                    .font(.title3.weight(.semibold))
                    .padding(.horizontal, 16)
                VStack(spacing: 0) {
                    ForEach(Array(vm.places.prefix(8).enumerated()), id: \.element.id) { index, place in
                        Button { onOpen(place) } label: {
                            HStack(spacing: 12) {
                                Image(systemName: place.markerSymbol)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.white)
                                    .frame(width: 30, height: 30)
                                    .background(place.markerTint.gradient, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                                Text(place.name)
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(.tertiary)
                            }
                            .frame(minHeight: 52)
                            .padding(.horizontal, 16)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        if index < min(vm.places.count, 8) - 1 {
                            Divider().padding(.leading, 58)
                        }
                    }
                }
                .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .padding(.horizontal, 16)
            }
        }
    }
}

// MARK: - Interest chip

private struct InterestChip: View {
    let interest: Interest
    let isOn: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: isOn ? "checkmark" : interest.symbol)
                    .font(.footnote.weight(.bold))
                    .contentTransition(.symbolEffect(.replace))
                Text(interest.label)
                    .font(.subheadline.weight(.semibold))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .foregroundStyle(isOn ? interest.tint : .primary)
            .background(isOn ? interest.tint.opacity(0.16) : Color(.tertiarySystemFill), in: Capsule())
            .frame(minHeight: 44)
            .contentShape(Capsule())
        }
        .buttonStyle(PressScaleStyle())
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

// MARK: - One row of suggestions

private struct SuggestionRow: View {
    let interest: Interest
    let state: SuggestionsModel.RowState
    let userLocation: CLLocationCoordinate2D?
    let onOpen: (Place) -> Void
    let onRetry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(interest.rowTitle, systemImage: interest.symbol)
                .font(.title3.weight(.semibold))
                .labelStyle(TintedIconLabelStyle(tint: interest.tint))
                .padding(.horizontal, 16)

            switch state {
            case .loading:
                cardsScroller {
                    ForEach(0..<3, id: \.self) { _ in SkeletonCard() }
                }
                .allowsHitTesting(false)
                .accessibilityLabel("Loading \(interest.rowTitle.lowercased())")
            case .failed:
                HStack {
                    Text("Couldn't load these.").foregroundStyle(.secondary)
                    Button("Try again", action: onRetry)
                        .foregroundStyle(Color.brand)
                }
                .font(.subheadline)
                .padding(.horizontal, 16)
            case .loaded(let list) where list.isEmpty:
                Text("Nothing popular found nearby.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 16)
            case .loaded(let list):
                cardsScroller {
                    ForEach(Array(list.enumerated()), id: \.element.id) { index, suggestion in
                        SuggestionCard(suggestion: suggestion, interest: interest,
                                       distance: distanceText(to: suggestion.place)) {
                            onOpen(suggestion.place)
                        }
                        .riseIn(index: index)
                    }
                }
            }
        }
    }

    private func cardsScroller<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            LazyHStack(spacing: 12) { content() }
                .padding(.horizontal, 16)
                .padding(.bottom, 12)   // room for the card shadow
        }
        .scrollTargetBehavior(.viewAligned)
    }

    private func distanceText(to place: Place) -> String? {
        guard let me = userLocation else { return nil }
        let meters = CLLocation(latitude: me.latitude, longitude: me.longitude)
            .distance(from: CLLocation(latitude: place.coordinate.latitude, longitude: place.coordinate.longitude))
        guard meters < 50_000 else { return nil }   // planning a trip elsewhere: distance means nothing
        return Measurement(value: meters, unit: UnitLength.meters)
            .formatted(.measurement(width: .abbreviated, usage: .road))
    }
}

private struct TintedIconLabelStyle: LabelStyle {
    let tint: Color
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 8) {
            configuration.icon.foregroundStyle(tint).font(.headline)
            configuration.title
        }
    }
}

private struct SuggestionCard: View {
    let suggestion: Suggestion
    let interest: Interest
    let distance: String?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 10) {
                Image(systemName: symbol)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(.white)
                    .frame(width: 44, height: 44)
                    .background(interest.tint.gradient, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                VStack(alignment: .leading, spacing: 3) {
                    Text(suggestion.place.name)
                        .font(.headline)
                        .foregroundStyle(.primary)
                        .lineLimit(2, reservesSpace: true)
                        .multilineTextAlignment(.leading)
                    if let kind = suggestion.kindLabel {
                        Text(kind).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
                HStack(spacing: 4) {
                    if let rating = suggestion.ratingText {
                        Image(systemName: "star.fill").foregroundStyle(.yellow)
                        Text(rating).monospacedDigit()
                    }
                    if let distance {
                        if suggestion.ratingText != nil { Text("·") }
                        Text(distance)
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
            .padding(14)
            .frame(width: 188, height: 168, alignment: .topLeading)
            .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .shadow(color: .black.opacity(0.04), radius: 1, y: 1)
            .shadow(color: .black.opacity(0.10), radius: 12, y: 8)
        }
        .buttonStyle(PressScaleStyle())
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens the guide")
    }

    /// The place's own category icon when it has one, otherwise the interest's.
    private var symbol: String {
        suggestion.place.category == .other ? interest.symbol : suggestion.place.markerSymbol
    }
}

private struct SkeletonCard: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(Color(UIColor.systemGray5))
                .frame(width: 44, height: 44)
                .shimmering()
            SkeletonBar()
            SkeletonBar(width: 90, height: 12)
            Spacer(minLength: 0)
            SkeletonBar(width: 70, height: 10)
        }
        .padding(14)
        .frame(width: 188, height: 168, alignment: .topLeading)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    }
}

// MARK: - Staggered entrance (UI guide: rise 10pt + fade, 45ms stagger)

private struct RiseIn: ViewModifier {
    let index: Int
    @State private var shown = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .opacity(shown ? 1 : 0)
            .offset(y: shown || reduceMotion ? 0 : 10)
            .onAppear {
                guard !shown else { return }
                if reduceMotion { shown = true; return }
                withAnimation(.smooth(duration: 0.46).delay(Double(min(index, 6)) * 0.045)) { shown = true }
            }
    }
}

private extension View {
    func riseIn(index: Int) -> some View { modifier(RiseIn(index: index)) }
}
