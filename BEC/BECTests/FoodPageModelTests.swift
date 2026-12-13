import Foundation
import CoreLocation
import UIKit
import Testing
@testable import BEC

/// The acceptance matrix from docs/lower-costs/google.md (G3), counted at the
/// phone: food searches, walking routes and map tiles per scripted interaction.
@MainActor
struct FoodPageModelTests {
    final class Clock {
        var date = Date(timeIntervalSince1970: 1_797_163_200)
        func advance(_ seconds: TimeInterval) { date.addTimeInterval(seconds) }
    }

    static let timesSquare = CLLocation(latitude: 40.7580, longitude: -73.9855)
    static let brooklyn = CLLocation(latitude: 40.6960, longitude: -73.9942)

    static func placesJSON(_ ids: [String] = ["a", "b", "c"]) -> Data {
        let items = ids.enumerated().map { index, id in
            """
            {"id":"\(id)","displayName":{"text":"Shop \(id)"},"formattedAddress":"\(index + 1) Broadway",
             "location":{"latitude":\(40.7590 + Double(index) * 0.001),"longitude":-73.9845},
             "currentOpeningHours":{"openNow":true},"hoursLabel":"closes 11pm",
             "reviews":[],"highlightedReview":null,"attributions":[]}
            """
        }
        return Data(#"{"places":["#.utf8) + Data(items.joined(separator: ",").utf8) + Data("]}".utf8)
    }

    static func directionsJSON(minutes: Int = 7, token: String? = "signed-token") -> Data {
        let tokenJSON = token.map { "\"\($0)\"" } ?? "null"
        return Data("""
        {"version":2,"durationMinutes":\(minutes),"blockDescription":"three blocks uptown",
         "warnings":["Walking directions are in beta."],"copyrights":"Map data ©2026 Google",
         "routeToken":\(tokenJSON)}
        """.utf8)
    }

    static let png: Data = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).image { context in
        UIColor.orange.setFill()
        context.fill(CGRect(x: 0, y: 0, width: 2, height: 2))
    }.pngData()!

    let transport = FakeTransport()
    let clock = Clock()

    init() {
        transport.defaults["places-proxy"] = .init(body: Self.placesJSON())
        transport.defaults["directions-proxy"] = .init(body: Self.directionsJSON())
        transport.defaults["maps-proxy"] = .init(body: Self.png, headers: ["Content-Type": "image/png"])
    }

    func makeModel(_ category: BEC.Category = .bec) -> FoodPageModel {
        let clock = self.clock
        return FoodPageModel(category: category, services: .using(transport), now: { clock.date })
    }

    /// [food searches, walking routes, map tiles]
    func counts() -> [Int] {
        [transport.count("places-proxy"), transport.count("directions-proxy"), transport.count("maps-proxy")]
    }

    // MARK: Matrix rows

    @Test func manhattanWithTheDrawerClosedRoutesOnceAndDrawsNoMap() async throws {
        let model = makeModel()
        await model.activate(origin: .device(Self.timesSquare, generation: 1))
        await model.waitForRoute()
        #expect(counts() == [1, 1, 0])
        let place = try #require(model.current)
        #expect(model.phase == .loaded)
        #expect(model.walk(to: place).minutes == 7)
        #expect(model.walk(to: place).approximate == false)
        #expect(model.routeResult(for: place)?.warnings == ["Walking directions are in beta."])
    }

    @Test func openingTheDrawerWhileRoutingReusesThatRoute() async {
        transport.delays["directions-proxy"] = .milliseconds(80)
        let model = makeModel()
        await model.activate(origin: .device(Self.timesSquare, generation: 1))
        #expect(model.isRoutePending)
        await model.loadPreview(colorHex: Category.bec.accentHex)
        #expect(counts() == [1, 1, 1])
        #expect(transport.body("maps-proxy")["routeToken"] as? String == "signed-token")
        #expect(transport.body("maps-proxy")["version"] as? Int == 2)
        guard case .ready = model.preview else { Issue.record("no preview"); return }
        // Closing and reopening the same drawer spends nothing.
        await model.loadPreview(colorHex: Category.bec.accentHex)
        #expect(counts() == [1, 1, 1])
    }

    @Test func brooklynEstimatesUntilARoutedPreviewIsOpened() async throws {
        let model = makeModel()
        await model.activate(origin: .device(Self.brooklyn, generation: 1))
        await model.waitForRoute()
        #expect(counts() == [1, 0, 0])
        let place = try #require(model.current)
        #expect(model.walk(to: place).approximate)
        await model.loadPreview(colorHex: Category.bec.accentHex)
        #expect(counts() == [1, 1, 1])
        #expect(model.walk(to: place).approximate == false)
    }

    @Test func passingTwoTabsBeforeSettlingOnPizzaSearchesOnce() async {
        let bec = makeModel(.bec), bagel = makeModel(.bagel), pizza = makeModel(.pizza)
        let origin = Origin.device(Self.timesSquare, generation: 1)
        for page in [bec, bagel] {
            let swipe = Task { await page.activate(origin: origin, delay: FoodPageModel.swipeDelay) }
            try? await Task.sleep(for: .milliseconds(20))
            swipe.cancel()
            await swipe.value
        }
        #expect(counts() == [0, 0, 0])
        await pizza.activate(origin: origin, delay: .milliseconds(10))
        await pizza.waitForRoute()
        #expect(counts() == [1, 1, 0])
        #expect(transport.body("places-proxy")["category"] as? String == "pizza")
    }

    @Test func comingBackMidSearchStartsAFreshSearchInsteadOfHanging() async {
        transport.delays["places-proxy"] = .milliseconds(150)
        let model = makeModel()
        let origin = Origin.device(Self.timesSquare, generation: 1)
        // The app goes inactive while the search is out, then comes straight back.
        let first = Task { await model.activate(origin: origin) }
        try? await Task.sleep(for: .milliseconds(30))
        first.cancel()
        await model.activate(origin: origin)
        await first.value
        await model.waitForRoute()
        // The cancelled search was already sent and may be billed; the page still loads.
        #expect(transport.count("places-proxy") == 2)
        #expect(model.phase == .loaded)
    }

    @Test func tappingAListedAlternateRoutesOnlyThatWalk() async throws {
        let model = makeModel()
        await model.activate(origin: .device(Self.timesSquare, generation: 1))
        await model.waitForRoute()
        let alternate = try #require(model.places.last)
        model.select(alternate)
        await model.waitForRoute()
        #expect(counts() == [1, 2, 0])
        #expect(model.current?.id == alternate.id)
        model.select(alternate)
        await model.waitForRoute()
        #expect(counts() == [1, 2, 0])
    }

    @Test func emptyFailedAndDeniedSearchesNeverRoute() async {
        transport.replies["places-proxy"] = [
            .init(body: Self.placesJSON([])),
            .init(status: 502),
            .init(status: 429, body: Data(#"{"error":"Too many requests","code":"budget_exhausted"}"#.utf8),
                  headers: ["Retry-After": "120"]),
        ]
        let empty = makeModel(.bec), failed = makeModel(.bagel), denied = makeModel(.pizza)
        let origin = Origin.device(Self.timesSquare, generation: 1)
        await empty.activate(origin: origin)
        await failed.activate(origin: origin)
        await denied.activate(origin: origin)
        #expect(empty.phase == .empty)
        #expect(failed.phase == .failed(.unavailable))
        #expect(denied.phase == .failed(.throttled(retryAfter: 120)))
        #expect(denied.retryAvailableAt == clock.date.addingTimeInterval(120))
        #expect(counts() == [3, 0, 0])

        // Swiping back does not hammer a denied search; a deliberate retry does.
        await denied.activate(origin: origin)
        #expect(counts() == [3, 0, 0])
        denied.retrySearch()
        await denied.activate(origin: origin)
        await denied.waitForRoute()
        #expect(counts() == [4, 1, 0])
    }

    @Test func redrawsAndReturningWithinAMinuteSpendNothing() async {
        let model = makeModel()
        let origin = Origin.device(Self.timesSquare, generation: 1)
        await model.activate(origin: origin)
        await model.waitForRoute()
        for _ in 0..<5 { await model.activate(origin: origin) }
        #expect(counts() == [1, 1, 0])
        // After a minute the hours are checked again; the same walk is not re-routed.
        clock.advance(61)
        await model.activate(origin: origin)
        await model.waitForRoute()
        #expect(counts() == [2, 1, 0])
    }

    @Test func aNewOriginWithTheSameDestinationSearchesAndRoutesOnce() async {
        let model = makeModel()
        await model.activate(origin: .device(Self.timesSquare, generation: 1))
        await model.waitForRoute()
        let moved = CLLocation(latitude: 40.7612, longitude: -73.9822)
        await model.activate(origin: .device(moved, generation: 2))
        await model.waitForRoute()
        #expect(counts() == [2, 2, 0])
    }

    // MARK: Stale replies, manual origins and previews

    @Test func aSlowRouteForAnEarlierSelectionIsIgnored() async throws {
        transport.replies["directions-proxy"] = [.init(body: Self.directionsJSON(minutes: 7)),
                                                 .init(body: Self.directionsJSON(minutes: 11))]
        transport.delays["directions-proxy"] = .milliseconds(60)
        let model = makeModel()
        await model.activate(origin: .device(Self.timesSquare, generation: 1))
        let second = try #require(model.places.dropFirst().first)
        model.select(second)
        await model.waitForRoute()
        #expect(model.walk(to: second).minutes == 11)
        #expect(model.walk(to: second).approximate == false)
        // The first request was already sent, so it still counts.
        #expect(counts() == [1, 2, 0])
    }

    @Test func aManualOriginNeverUsesTheGridAndRoutesOnlyWhenAsked() async throws {
        let union = ManualOrigin(label: "Union Square", latitude: 40.7359, longitude: -73.9911, placeID: "ChIJunion")
        let model = makeModel()
        await model.activate(origin: .manual(union, generation: 1))
        await model.waitForRoute()
        #expect(counts() == [1, 0, 0])
        #expect(transport.body("places-proxy")["latitude"] as? Double == 40.7359)
        let place = try #require(model.current)
        #expect(model.walk(to: place).approximate)
        await model.loadPreview(colorHex: "FF6600")
        #expect(counts() == [1, 1, 1])
        #expect(transport.body("directions-proxy")["originLat"] as? Double == 40.7359)
    }

    @Test func anExpiredTokenIsLeftOutAndNoNewRouteIsRequested() async {
        let model = makeModel()
        await model.activate(origin: .device(Self.timesSquare, generation: 1))
        await model.waitForRoute()
        clock.advance(300)
        await model.loadPreview(colorHex: Category.bec.accentHex)
        #expect(counts() == [1, 1, 1])
        #expect(transport.body("maps-proxy")["routeToken"] == nil)
    }

    @Test func aDisabledOrFailedPreviewFallsBackToTheLinkOnce() async {
        transport.defaults["maps-proxy"] = .init(status: 503, body: Data(#"{"error":"x","code":"disabled"}"#.utf8))
        transport.replies["directions-proxy"] = [.init(status: 502)]
        let model = makeModel()
        await model.activate(origin: .device(Self.timesSquare, generation: 1))
        await model.waitForRoute()
        #expect(model.route == .failed)
        await model.loadPreview(colorHex: Category.bec.accentHex)
        await model.loadPreview(colorHex: Category.bec.accentHex)
        #expect(counts() == [1, 1, 1])
        guard case .unavailable = model.preview else { Issue.record("expected a link fallback"); return }
        #expect(transport.body("maps-proxy")["routeToken"] == nil)
    }
}
