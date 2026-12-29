import AuthenticationServices
import StoreKit
import SwiftUI

/// Account, plan, narration, interests and privacy.
struct SettingsView: View {
    @Environment(AppModel.self) private var app
    @State private var sheet: SettingsSheet?

    var body: some View {
        NavigationStack {
            Form {
                AccountSection()
                PlanSection(sheet: $sheet)
                Section {
                    NavigationLink { NearbyAlertsSettingsView().onOpen(log: .walkOpened) } label: { SettingLabel("Walk mode", "figure.walk.motion", .green) }
                } footer: { Text("Get a nudge when you walk past a favorite or somewhere worth seeing.") }
                NarrationSection()
                Section {
                    NavigationLink { InterestsPage().onOpen(log: .interestsOpened) } label: { SettingLabel("Interests", "heart.text.square.fill", .pink) }
                }
                PrivacySection(sheet: $sheet)
                AboutSection()
            }
            // Here and not on the rows that open them: a row that leaves the screen, as when the phone
            // is turned, would take its sheet along.
            .sheet(item: $sheet) { sheet in
                switch sheet {
                case .plus: PaywallView()
                case .deleteAccount: DeleteAccountView()
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { DoneButton() }
        }
        .accessibilityIdentifier("settings")
        .task(id: app.account.profile?.id) { await app.tokens.refresh() }   // signing in can change whose they are
    }
}

private enum SettingsSheet: Identifiable {
    case plus, deleteAccount
    var id: Self { self }
}

/// An icon on a colored tile, as in the Settings app.
struct SettingLabel: View {
    let title: String
    let symbol: String
    let tint: Color
    let titleColor: Color
    /// Goes below the title.
    let detail: String?
    @Environment(\.dynamicTypeSize) private var typeSize

    init(_ title: String, _ symbol: String, _ tint: Color, titleColor: Color = .primary, detail: String? = nil) {
        self.title = title
        self.symbol = symbol
        self.tint = tint
        self.titleColor = titleColor
        self.detail = detail
    }

    var body: some View {
        // In very large text iOS lets words go on below the symbol, and starts every text in a label beside it. So the
        // detail goes below the label.
        if typeSize.isAccessibilitySize, detail != nil {
            VStack(alignment: .leading, spacing: 2) {
                label { titleText }
                detailText.fadesWhenDisabled()
            }
        } else {
            label { VStack(alignment: .leading, spacing: 2) { titleText; detailText } }
        }
    }

    private var titleText: some View { Text(title).foregroundStyle(titleColor) }

    @ViewBuilder private var detailText: some View {
        if let detail { Text(detail).font(.subheadline).foregroundStyle(Color.secondary) }
    }

    private func label(@ViewBuilder _ words: () -> some View) -> some View {
        Label {
            words().fadesWhenDisabled()
        } icon: {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .semibold))
                .imageScale(.medium)   // in a list iOS draws symbols larger than their size, and in very large text smaller
                .foregroundStyle(.white)
                .frame(width: 29, height: 29)
                .background(tint.gradient, in: .rect(cornerRadius: 7, style: .continuous))
        }
    }
}

// MARK: - Account

private struct AccountSection: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let account = app.account
        Section {
            if account.isSignedIn {
                HStack(spacing: Space.m) {
                    Image(systemName: "person.crop.circle.fill")
                        .font(.system(size: 44))
                        .foregroundStyle(LinearGradient.brand)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(account.displayName).font(.headline)
                        Text(account.profile?.usesApple == true ? "Signed in with Apple" : "Signed in with email")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
                Button("Sign out") { Task { await account.signOut() } }
            } else {
                VStack(alignment: .leading, spacing: Space.m) {
                    Text("Keep your places on every device").font(.headline)
                    Text("Signing in is optional. It keeps your lists and your subscription if you change phones.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    AppleSignInButton()
                }
                .padding(.vertical, 4)
                NavigationLink("Use email instead") { EmailSignInView().onOpen(log: .accountEmailOpened) }
            }
            if let error = account.errorMessage {
                Text(error).font(.footnote).foregroundStyle(.red)
            }
        }
        .disabled(account.isWorking)
    }
}

struct AppleSignInButton: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        SignInWithAppleButton(.continue) { request in
            Journey.log(.accountAppleTapped)
            app.account.prepareAppleRequest(request)
        } onCompletion: { result in
            Task { await app.account.finishAppleSignIn(result) }
        }
        .modifier(AppleButtonLook())
    }
}

/// Apple's button in the shape of ours. Its words are as large as its height allows, so it grows with the text.
private struct AppleButtonLook: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric private var height: CGFloat = 50

    func body(content: Content) -> some View {
        content
            .signInWithAppleButtonStyle(colorScheme == .dark ? .white : .black)
            .frame(height: min(height, 62))
            .clipShape(.capsule)
            .id(colorScheme)   // the button keeps its first style otherwise
    }
}

private struct EmailSignInView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var isNew = false
    @State private var email = ""
    @State private var password = ""

    var body: some View {
        let account = app.account
        Form {
            Picker("", selection: $isNew.onPick { Journey.log(.accountKindPicked, $0 ? .signUp : .signIn) }) {
                Text("Sign in").tag(false)
                Text("Create account").tag(true)
            }
            .pickerStyle(.segmented)
            .listRowBackground(Color.clear)
            .listRowInsets(.init())

            Section {
                TextField("Email", text: $email)
                    .textContentType(isNew ? .emailAddress : .username)
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField("Password", text: $password)
                    .textContentType(isNew ? .newPassword : .password)
            } footer: {
                if let error = account.errorMessage { Text(error).foregroundStyle(.red) }
                else if isNew { Text("At least \(AccountModel.minimumPasswordLength) characters.") }
            }

            Section {
                Button(action: submit) {
                    HStack {
                        Spacer()
                        if account.isWorking { ProgressView() } else { Text(isNew ? "Create account" : "Sign in").font(.headline) }
                        Spacer()
                    }
                }
                .disabled(!email.contains("@") || password.isEmpty || account.isWorking)
                if !isNew {
                    Button("Forgot password?") { Task { await account.sendPasswordReset(to: email) } }
                        .disabled(!email.contains("@"))
                }
            }
        }
        .navigationTitle(isNew ? "Create account" : "Sign in")
        .navigationBarTitleDisplayMode(.inline)
        .alert("Check your email", isPresented: Binding { account.notice != nil } set: { if !$0 { account.notice = nil } }) {} message: {
            Text(account.notice ?? "")
        }
        .onChange(of: isNew) { account.errorMessage = nil }
        .onChange(of: email) { before, _ in if before.isEmpty { Journey.log(.accountTyped) } }
        .onDisappear { account.errorMessage = nil }
    }

    private func submit() {
        Journey.log(.accountEmailSubmitted, isNew ? .signUp : .signIn)
        Task {
            if isNew { await app.account.createAccount(email: email, password: password) }
            else { await app.account.signIn(email: email, password: password) }
            if app.account.isSignedIn { dismiss() }
        }
    }
}

// MARK: - Plan

private struct PlanSection: View {
    @Binding var sheet: SettingsSheet?
    @Environment(AppModel.self) private var app
    @State private var managesSubscription = false

    var body: some View {
        let account = app.account
        Section {
            Button {
                Journey.log(account.isSubscribed ? .plusManageTapped : .plusShown)
                if account.isSubscribed { managesSubscription = true } else { sheet = .plus }
            } label: {
                HStack {
                    SettingLabel(account.plan.name, "sparkles", .brandFill)
                    Spacer()
                    if account.isSubscribed { Text("Manage").foregroundStyle(Color.secondary) }
                    // The one iOS draws in the other rows, but this row opens a sheet.
                    Image(systemName: "chevron.right").font(.body.weight(.semibold)).imageScale(.small).foregroundStyle(Color(.tertiaryLabel))
                }
            }
            .manageSubscriptionsSheet(isPresented: $managesSubscription)
            if app.tokens.isAvailable {
                NavigationLink { TokensPage().onOpen(log: .tokensOpened) } label: {
                    LabeledContent {
                        if let balance = app.tokens.balance { Text("\(balance.left) left") }
                    } label: {
                        SettingLabel("Tokens", "circle.hexagongrid.fill", .orange)
                    }
                }
                .accessibilityIdentifier("tokensRow")
            }
            if !account.isSubscribed, let days = account.freeDaysLeft { FreeDays(left: days) }
        } footer: {
            if !account.isSubscribed {
                Text("A free day is used on days you open a guide or ask the trip planner. Other days don’t count.")
            }
        }
    }
}

private struct FreeDays: View {
    let left: Int

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s) {
            HStack {
                Text("Free days left")
                Spacer()
                Text("\(left) of \(AccountModel.freeDays)").foregroundStyle(.secondary).monospacedDigit()
            }
            HStack(spacing: 5) {
                ForEach(0..<AccountModel.freeDays, id: \.self) { day in
                    Capsule().fill(day < left ? Color.brand : Color.fill).frame(height: 6)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Narration and interests

private struct NarrationSection: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        @Bindable var settings = app.settings
        Section("Narration") {
            Toggle(isOn: $settings.autoPlay.onPick { Journey.log($0 ? .settingsAutoplayOn : .settingsAutoplayOff) }) {
                SettingLabel("Play when a guide opens", "play.circle.fill", .orange)
            }
            Picker(selection: $settings.narrationSpeed) {
                ForEach(AppSettings.speeds, id: \.self) { speed in
                    Text("\(speed.formatted(.number.precision(.fractionLength(0...2))))×").tag(speed)
                }
            } label: { SettingLabel("Speed", "gauge.with.dots.needle.67percent", .blue) }
        }
        .onChange(of: settings.narrationSpeed) { _, speed in app.player.speed = speed }
    }
}

private struct InterestsPage: View {
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Space.l) {
                Text("Discover shows a row for each, and the trip planner keeps them in mind.").foregroundStyle(.secondary)
                InterestChips()
            }
            .padding(Space.gutter)
        }
        .navigationTitle("Interests")
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: - Privacy

private struct PrivacySection: View {
    @Binding var sheet: SettingsSheet?
    @Environment(AppModel.self) private var app

    var body: some View {
        @Bindable var settings = app.settings
        Section("Privacy") {
            Toggle(isOn: $settings.sharesSteps.onPick { Journey.current?.turn(on: $0) }) {
                SettingLabel("Help improve World Guide", "chart.bar.fill", .indigo,
                             detail: "Notes which buttons you tap and when, but not your account or which places you look at. Turning it off deletes these notes.")
            }
            .accessibilityIdentifier("sharesSteps")
            Button {
                Journey.log(.recentCleared)
                app.recents.clear()
            } label: { SettingLabel("Clear recently viewed", "clock.arrow.circlepath", .gray) }
                .disabled(app.recents.places.isEmpty)
            Button(role: .destructive) {
                Journey.log(.accountDeleteOpened)
                sheet = .deleteAccount
            } label: {
                SettingLabel("Delete account and data", "trash.fill", .red, titleColor: .red)
            }
        }
    }
}

/// Says what goes away, then confirms. People who signed in with Apple confirm with Apple, which
/// also ends World Guide's access to their Apple Account.
private struct DeleteAccountView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    /// Trouble at Apple mustn't keep anyone from deleting their account. When Apple says itself what went wrong, all we
    /// hear is that its sheet was closed.
    @State private var hasAskedApple = false
    @State private var goesWithoutApple = false

    var body: some View {
        let account = app.account
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Space.l) {
                    Text("This removes your saved places, your lists, your usage history and your account. It can’t be undone.")
                    Group {
                        if let extra = app.tokens.balance?.extra, extra > 0 { Text("Your \(extra.formatted()) extra tokens go with it.") }
                        if account.usedDays?.isEmpty == false { Text("If you start again later, you won’t get new free days.") }
                        Text("This doesn’t cancel a subscription. To cancel it, open the Settings app, tap your name, then Subscriptions.")
                    }
                    .foregroundStyle(.secondary)
                    if let error = account.errorMessage { Text(error).font(.footnote).foregroundStyle(.red) }
                    confirmation.padding(.top, Space.l)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(Space.gutter)
            }
            .scrollBounceBehavior(.basedOnSize)
            .navigationTitle("Delete account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { CloseButton() }
        }
        .accessibilityIdentifier("deleteAccount")
        .halfSheet()
        .interactiveDismissDisabled(account.isWorking)
        .onAppear { account.errorMessage = nil }
        .onDisappear { account.errorMessage = nil }
    }

    @ViewBuilder private var confirmation: some View {
        let account = app.account
        if account.isWorking {
            ProgressView().frame(maxWidth: .infinity)
        } else if account.profile?.usesApple == true, !account.isDoneWithApple, !goesWithoutApple {
            SignInWithAppleButton(.continue) { account.prepareAppleRequest($0) } onCompletion: { result in
                switch result {
                case .success(let authorization):
                    let apple = authorization.credential as? ASAuthorizationAppleIDCredential
                    Task { await delete(confirmedBy: apple) }
                case .failure(let error):
                    hasAskedApple = true
                    goesWithoutApple = account.appleFailed(error, saying: "Apple couldn’t confirm it’s you. You can delete everything without Apple.")
                }
            }
            .modifier(AppleButtonLook())
            Text("Confirm with Apple to delete.").font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity)
            if hasAskedApple {
                Button("Delete without Apple") { goesWithoutApple = true }.frame(maxWidth: .infinity)
            }
        } else {
            Button(role: .destructive) { Task { await delete() } } label: {
                Text("Delete everything").font(.headline).frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .tint(.redFill)
            .buttonBorderShape(.capsule)
            .controlSize(.extraLarge)
        }
    }

    private func delete(confirmedBy apple: ASAuthorizationAppleIDCredential? = nil) async {
        if await app.account.deleteAccount(confirmedBy: apple) {
            dismiss()
            app.router.sheet = nil
            app.toasts.show("Your data was deleted", symbol: "checkmark.circle.fill")
        } else if apple != nil {
            hasAskedApple = true   // it may have been Apple's answer that Firebase didn't take
        }
    }
}

// MARK: - About

private struct AboutSection: View {
    var body: some View {
        Section {
            NavigationLink("Privacy policy") { LegalPage(document: .privacy) }
            NavigationLink("Terms of service") { LegalPage(document: .terms) }
        } footer: {
            Text("World Guide \(Bundle.main.version). Guides are written by AI and can be wrong. Places from Google. Maps from Apple. Photos from Wikimedia Commons.")
        }
    }
}

extension Bundle {
    /// "2.0 (14)"
    var version: String {
        let short = infoDictionary?["CFBundleShortVersionString"] as? String ?? "?"
        let build = infoDictionary?["CFBundleVersion"] as? String ?? "?"
        return "\(short) (\(build))"
    }
}
