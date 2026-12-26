import Foundation
import Testing
@testable import WorldGuide

@MainActor
struct TokenTests {
    /// What the backend sends. functions/src/tokens.test.ts keeps the file equal to its real answer.
    private func sampleText() throws -> String {
        try String(contentsOf: #require(Bundle(for: FakeTokens.self).url(forResource: "tokens", withExtension: "json")), encoding: .utf8)
    }

    private func read(_ text: String) throws -> TokenBalance { try JSONDecoder().decode(TokenBalance.self, from: Data(text.utf8)) }

    @Test func readsWhatTheBackendSends() throws {
        let balance = try read(sampleText())
        #expect(balance.used == 176 && balance.limit == 2_000 && balance.left == 1_824)
        #expect(balance.uses == [.guide: 62, .famousGuide: 38, .area: 58, .plan: 9, .map: 4])
        #expect(balance.prices == [.guide: 17, .famousGuide: 38, .area: 170, .venue: 12, .plan: 1, .map: 4], "the most that one takes")
        #expect(balance.others == 5, "the real costs were ahead")
    }

    /// Something new shows as "Other" until an app knows it. This says when it's time to teach the app.
    @Test func thePageKnowsEverythingThatTakesTokens() throws {
        struct Reply: Decodable { let prices: [String: Int] }
        let actions = try JSONDecoder().decode(Reply.self, from: Data(sampleText().utf8)).prices.keys
        #expect(actions.count == 12 && actions.filter { TokenKind(action: $0) == nil }.isEmpty)
        let newer = try read(sampleText().replacingOccurrences(of: #""trip_plan""#, with: #""postcard""#))
        #expect(newer.uses[.plan] == nil && newer.others == 14)
    }

    @Test func nothingIsLeftPastTheLimit() {
        #expect(TokenBalance(used: 2_012, limit: 2_000, uses: [.guide: 2_012], prices: [:]).left == 0)
    }

    @Test func tokensStartOverOnTheFirstInUTC() throws {
        let us = Locale(identifier: "en_US")
        func next(_ now: String) throws -> String { try TokenBalance.startsOver(after: Date(now, strategy: .iso8601), locale: us) }
        #expect(try next("2026-12-26T14:00:00-06:00") == "January 1")
        #expect(try next("2027-01-31T17:59:59-06:00") == "February 1")
        #expect(try next("2027-01-31T18:00:00-06:00") == "March 1", "it's February in London")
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
}
