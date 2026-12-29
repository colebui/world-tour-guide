import Foundation
import Testing
@testable import WorldGuide

@MainActor
struct TokenTests {
    /// What the backend sends. functions/src/plans.test.ts keeps the file equal to its real answer.
    private func sampleText() throws -> String {
        try String(contentsOf: #require(Bundle(for: FakeTokens.self).url(forResource: "tokens", withExtension: "json")), encoding: .utf8)
    }

    private func read(_ text: String) throws -> TokenBalance { try JSONDecoder().decode(TokenBalance.self, from: Data(text.utf8)) }

    @Test func readsWhatTheBackendSends() throws {
        let balance = try read(sampleText())
        #expect(balance.used == 176 && balance.limit == 400 && balance.extra == 500)
        #expect(balance.leftThisMonth == 224 && balance.left == 724)
        #expect(try balance.resetsAt == Date("2027-01-20T15:00:00Z", strategy: .iso8601))
        #expect(balance.uses == [.guide: 62, .famousGuide: 38, .venue: 12, .plan: 9, .map: 50])
        #expect(balance.prices == [.guide: 17, .famousGuide: 38, .venue: 12, .plan: 1, .map: 4], "the most that one takes")
        #expect(balance.others == 5, "the real costs were ahead")
        #expect(balance.tokens(with: .plus) == 400 && balance.tokens(with: .pro) == 800 && balance.tokens(with: .free) == nil)
        #expect(balance.packs == ["worldguide.tokens.200": 200, "worldguide.tokens.500": 500, "worldguide.tokens.1200": 1_200])
    }

    /// Something new shows as "Other" until an app knows it. This says when it's time to teach the app.
    @Test func thePageKnowsEverythingThatTakesTokens() throws {
        struct Reply: Decodable { let prices: [String: Int] }
        let actions = try JSONDecoder().decode(Reply.self, from: Data(sampleText().utf8)).prices.keys
        #expect(actions.count == 11 && actions.filter { TokenKind(action: $0) == nil }.isEmpty)
        let newer = try read(sampleText().replacingOccurrences(of: #""trip_plan""#, with: #""postcard""#))
        #expect(newer.uses[.plan] == nil && newer.others == 14)
    }

    @Test func pastTheLimitOnlyExtraOnesAreLeft() {
        #expect(TokenBalance.with(used: 412, of: 400).left == 0)
        #expect(TokenBalance.with(used: 412, of: 400, extra: 30).left == 30)
    }

    @Test func theNewOnesAreThereOnTheDayItSays() throws {
        func day(_ time: String, in zone: String) throws -> String {
            let balance = TokenBalance.with(used: 0, of: 50, resetsAt: try Date(time, strategy: .iso8601))
            return try balance.nextDay(in: #require(TimeZone(identifier: zone)), locale: Locale(identifier: "en_US"))
        }
        #expect(try day("2027-01-01T00:00:00Z", in: "America/Chicago") == "January 1", "that's still New Year's Eve there")
        #expect(try day("2027-01-01T00:00:00Z", in: "Asia/Tokyo") == "January 1")
        #expect(try day("2027-01-20T15:30:00Z", in: "America/Chicago") == "January 20")
        #expect(try day("2027-01-20T15:30:00Z", in: "Asia/Tokyo") == "January 21", "they come after midnight there")
    }

    @Test func oldNumbersStayUntilThereAreNewOnes() async {
        let source = FakeTokens(), store = TokenStore(source: source)
        #expect(store.isAvailable && store.balance == nil && !store.hasFailed)
        source.error = URLError(.notConnectedToInternet)
        await store.refresh()
        #expect(store.balance == nil && store.hasFailed && store.isAvailable)
        source.error = nil
        await store.refresh()
        #expect(store.balance == source.answer && !store.hasFailed)
        source.error = URLError(.timedOut)
        await store.refresh()
        #expect(store.balance == source.answer && store.hasFailed)
    }

    @Test func aBackendWithoutTokensIsNotAskedAboutThem() async {
        let source = FakeTokens(), store = TokenStore(source: source)
        source.error = BackendFailure.notThere
        await store.refresh()
        #expect(!store.isAvailable)
        source.error = nil
        await store.refresh()
        #expect(store.isAvailable && store.balance != nil, "it has them now")
    }

    @Test func itSaysWhenThereAreMore() async {
        let source = FakeTokens(), store = TokenStore(source: source)
        var told = 0
        store.onMore = { told += 1 }
        for (used, extra, expected) in [(400, 0, 0), (400, 0, 0), (400, 200, 1), (400, 180, 1), (0, 180, 2)] {
            source.answer = .with(used: used, of: 400, extra: extra)
            await store.refresh()
            #expect(told == expected, "\(used) used, \(extra) extra")
        }
    }

    @Test func boughtTokensAreWaitedFor() async {
        let source = FakeTokens(), store = TokenStore(source: source, waits: Array(repeating: .zero, count: 5))
        await store.refresh()
        source.first = [source.answer, source.answer]
        source.answer = .with(used: 30, of: 400, extra: 500)
        await store.waitForMore()
        #expect(store.balance?.extra == 500 && !store.isExpectingMore && source.asked == 4, "and not asked about again")
    }

    @Test func tokensThatTakeLongerAreThereWhenSomeoneLooksAgain() async {
        let source = FakeTokens(), store = TokenStore(source: source, waits: [.zero, .zero])
        await store.refresh()
        source.error = URLError(.timedOut)
        await store.waitForMore()
        #expect(store.isExpectingMore && source.asked == 3)
        source.error = nil
        await store.refresh()
        #expect(store.isExpectingMore, "still the same number")
        source.answer = .with(used: 31, of: 400, extra: 500)
        await store.refresh()
        #expect(!store.isExpectingMore)
    }
}

@MainActor
struct PlanTests {
    @Test func theProductSaysWhichPlanItIs() {
        #expect(Plan(product: nil) == .free && Plan(product: "worldguide.plus.monthly") == .plus && Plan(product: "worldguide.pro.monthly") == .pro)
        #expect(Plan(product: "") == .plus && Plan(product: "worldguide.max.yearly") == .plus, "a newer one gives at least Plus")
        #expect(Plan.free < .plus && Plan.plus < .pro)
    }

    @Test func aSubscriptionOpensEveryDay() {
        let account = TestApp(usedDays: (1...5).map { "2026-11-0\($0)" }).app.account
        #expect(account.needsPlus && !account.isSubscribed)
        for plan in [Plan.plus, .pro] {
            account.update(plan: plan)
            #expect(account.isSubscribed && account.isTodayOpen && !account.needsPlus)
        }
        account.update(plan: .free)
        #expect(account.needsPlus)
    }
}

@MainActor
struct ShopTests {
    private let source = FakeShop()
    private let products = [TokenBalance.pro: 800, TokenBalance.plus: 400]

    @Test func theSmallestComesFirst() async {
        let shop = ShopModel(source: source)
        #expect(shop.offers(for: products).isEmpty)
        await shop.load(Array(products.keys))
        #expect(shop.offers(for: products).map(\.offer.id) == [TokenBalance.plus, TokenBalance.pro])
        #expect(shop.offers(for: products).map(\.tokens) == [400, 800])
        #expect(shop.offers(for: ["worldguide.tokens.9": 9]).isEmpty, "the App Store doesn't have that one")
    }

    @Test func pricesAreAskedForOnce() async {
        let shop = ShopModel(source: source)
        await shop.load([TokenBalance.plus])
        await shop.load([TokenBalance.plus])
        #expect(source.asked.count == 1)
        await shop.load([TokenBalance.plus, TokenBalance.pack])
        #expect(source.asked.count == 2, "there's something new")
    }

    @Test func withoutPricesItSaysSoAndCanTryAgain() async {
        let shop = ShopModel(source: source)
        source.hasOffers = false
        await shop.load([TokenBalance.plus])
        #expect(shop.errorMessage != nil && !shop.isLoading)
        source.hasOffers = true
        await shop.load([TokenBalance.plus])
        #expect(shop.errorMessage == nil && shop.offers(for: products).count == 1)
    }

    @Test func aClosedShopIsNotAsked() async {
        source.isOpen = false
        let shop = ShopModel(source: source)
        await shop.load([TokenBalance.plus])
        #expect(source.asked.isEmpty && shop.errorMessage == nil)
    }

    @Test func itSaysHowAPurchaseWent() async {
        let shop = ShopModel(source: source), pack = Offer(id: TokenBalance.pack, price: "$6.99", period: nil)
        #expect(await shop.buyTokens(pack, tokens: 500) && shop.errorMessage == nil && source.bought == [pack.id])
        source.answer = .success(false)
        #expect(await !shop.buyTokens(pack, tokens: 500) && shop.errorMessage == nil, "they changed their mind")
        source.answer = .failure(URLError(.timedOut))
        #expect(await !shop.buyTokens(pack, tokens: 500) && shop.errorMessage?.contains("weren’t charged") == true)
        source.answer = .failure(PurchaseIsWaiting())
        #expect(await !shop.buyTokens(pack, tokens: 500) && shop.errorMessage?.contains("approval") == true)
        #expect(source.bought.count == 1 && !shop.isWorking)
    }

    @Test func restoringSaysWhenThereIsNothing() async {
        let shop = ShopModel(source: source)
        await shop.restore()
        #expect(shop.errorMessage == "No active subscription was found for this Apple Account.")
        source.tellPlan(.pro)
        await shop.restore()
        #expect(shop.errorMessage == nil && shop.plan == .pro)
        source.answer = .failure(URLError(.timedOut))
        await shop.restore()
        #expect(shop.errorMessage == "Couldn’t check for purchases. Try again.")
    }
}
