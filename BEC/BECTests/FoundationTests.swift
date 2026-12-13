import Foundation
import CoreLocation
import Testing
@testable import BEC

/// Records every request and answers from a queue of canned responses.
final class FakeTransport: HTTPTransport {
    struct Reply {
        var status = 200
        var body = Data("{}".utf8)
        var headers: [String: String] = [:]
        var error: Error?
    }

    private(set) var requests: [URLRequest] = []
    /// Consumed in order per function name.
    var replies: [String: [Reply]] = [:]
    /// Used when a function's queue is empty.
    var defaults: [String: Reply] = [:]
    var fallback = Reply()
    /// Simulated latency per function. Cancellation during it still counts as a dispatch.
    var delays: [String: Duration] = [:]

    /// JSON body of the nth request to a function.
    func body(_ function: String, _ index: Int = 0) -> [String: Any] {
        let matching = requests.filter { $0.url?.lastPathComponent == function }
        guard index < matching.count, let data = matching[index].httpBody,
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return object
    }

    /// Function names, in order, e.g. ["places-proxy", "directions-proxy"].
    var calls: [String] { requests.compactMap { $0.url?.lastPathComponent } }

    func count(_ function: String) -> Int { calls.filter { $0 == function }.count }

    func enqueue(_ function: String, _ reply: Reply) {
        replies[function, default: []].append(reply)
    }

    func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
        requests.append(request)
        let function = request.url?.lastPathComponent ?? ""
        var reply = defaults[function] ?? fallback
        if var queue = replies[function], !queue.isEmpty {
            reply = queue.removeFirst()
            replies[function] = queue
        }
        if let delay = delays[function] {
            do { try await Task.sleep(for: delay) } catch { throw URLError(.cancelled) }
        }
        if let error = reply.error { throw error }
        let response = HTTPURLResponse(url: request.url!, statusCode: reply.status,
                                       httpVersion: "HTTP/1.1", headerFields: reply.headers)!
        return (reply.body, response)
    }
}

struct APIClientTests {
    private struct Body: Encodable { let query: String }

    @Test func sendsTheClientHeaderAndJSON() async throws {
        let transport = FakeTransport()
        transport.fallback = .init(body: Data(#"{"ok":true}"#.utf8))
        let (data, _) = try await APIClient(transport: transport).post("geocode-proxy", body: Body(query: "x"))
        let request = try #require(transport.requests.first)
        #expect(String(decoding: data, as: UTF8.self) == #"{"ok":true}"#)
        #expect(request.httpMethod == "POST")
        #expect(request.value(forHTTPHeaderField: "x-bec-client") == "2")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(request.url?.absoluteString == "https://zpstulodssnymskvjuya.supabase.co/functions/v1/geocode-proxy")
    }

    @Test func statusIsCheckedBeforeDecoding() async {
        let cases: [(FakeTransport.Reply, APIError)] = [
            (.init(status: 429, body: Data(#"{"error":"Too many requests","code":"budget_exhausted"}"#.utf8),
                   headers: ["Retry-After": "120"]), .throttled(retryAfter: 120)),
            (.init(status: 429), .throttled(retryAfter: nil)),
            (.init(status: 404, body: Data(#"{"error":"x","code":"not_found"}"#.utf8)), .notFound),
            (.init(status: 503, body: Data(#"{"error":"x","code":"disabled"}"#.utf8)), .disabled),
            (.init(status: 503, body: Data(#"{"error":"x","code":"guard_unavailable"}"#.utf8)), .unavailable),
            (.init(status: 502), .unavailable),
            (.init(status: 400), .unavailable),
            (.init(error: URLError(.notConnectedToInternet)), .offline),
            (.init(error: URLError(.timedOut)), .unavailable),
        ]
        for (reply, expected) in cases {
            let transport = FakeTransport()
            transport.fallback = reply
            await #expect(throws: expected) {
                _ = try await APIClient(transport: transport).post("spot-proxy", body: Body(query: "x"))
            }
        }
    }

    @Test func cancellationIsNotAFailure() async {
        let transport = FakeTransport()
        transport.fallback = .init(error: URLError(.cancelled))
        await #expect(throws: CancellationError.self) {
            _ = try await APIClient(transport: transport).post("spot-proxy", body: Body(query: "x"))
        }
    }

    @Test func malformedSuccessIsAnInvalidResponse() async {
        struct Expected: Decodable { let results: [String] }
        let transport = FakeTransport()
        transport.fallback = .init(body: Data(#"{"error":"nope"}"#.utf8))
        await #expect(throws: APIError.invalidResponse) {
            _ = try await APIClient(transport: transport).decode(Expected.self, from: "geocode-proxy", body: Body(query: "x"))
        }
    }

    @Test func attributionLinksMustBeHTTPS() {
        #expect(ProviderAttribution(provider: "A", providerUri: "https://a.example").url != nil)
        #expect(ProviderAttribution(provider: "A", providerUri: "javascript:alert(1)").url == nil)
        #expect(ProviderAttribution(provider: "A", providerUri: nil).url == nil)
    }
}

struct GoogleMapsLinkTests {
    private func query(_ url: URL?) -> [String: String] {
        let items = URLComponents(url: url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
    }

    @Test func liveGPSLeavesTheOriginToMaps() {
        let url = GoogleMapsLink.walking(destinationName: "Joe's Pizza & Co+", latitude: 40.7303,
                                         longitude: -74.0023, placeID: "ChIJ_abc-123", origin: nil)
        #expect(url?.absoluteString.hasPrefix("https://www.google.com/maps/dir/?api=1&travelmode=walking") == true)
        #expect(url?.absoluteString.contains("%26") == true)
        #expect(url?.absoluteString.contains("%2B") == true)
        let items = query(url)
        #expect(items["destination"] == "Joe's Pizza & Co+")
        #expect(items["destination_place_id"] == "ChIJ_abc-123")
        #expect(items["origin"] == nil)
    }

    @Test func manualOriginIsPassedExplicitly() {
        let union = ManualOrigin(label: "Union Square", latitude: 40.7359, longitude: -73.9911)
        let items = query(GoogleMapsLink.walking(destinationName: nil, latitude: 40.7303, longitude: -74.0023,
                                                 placeID: nil, origin: union))
        #expect(items["origin"] == "40.735900,-73.991100")
        #expect(items["destination"] == "40.730300,-74.002300")
        #expect(items["destination_place_id"] == nil)
    }

    @Test func aNameWithoutAValidIDFallsBackToCoordinates() {
        let items = query(GoogleMapsLink.walking(destinationName: "Shop", latitude: 1, longitude: 2,
                                                 placeID: "bad/id", origin: nil))
        #expect(items["destination"] == "1.000000,2.000000")
        #expect(items["destination_place_id"] == nil)
    }

    @Test func originsCompareByGenerationAndPlace() {
        let a = ManualOrigin(label: "Union Square", latitude: 40.7359, longitude: -73.9911, placeID: "x")
        let b = ManualOrigin(label: "Union Sq", latitude: 40.7360, longitude: -73.9912)
        #expect(a.isSamePlace(as: b))
        #expect(!a.isSamePlace(as: ManualOrigin(label: "Astor", latitude: 40.7295, longitude: -73.9910)))
        let manual = Origin.manual(a, generation: 3)
        #expect(manual.isManual && !manual.usesDeviceGeometry && !manual.routesEagerly)
        #expect(manual.manual?.label == "Union Square")
        // Times Square on a device fix routes up front; Brooklyn does not.
        #expect(Origin.device(.init(latitude: 40.7580, longitude: -73.9855), generation: 1).routesEagerly)
        #expect(!Origin.device(.init(latitude: 40.6960, longitude: -73.9942), generation: 1).routesEagerly)
        #expect(manual != Origin.manual(a, generation: 4))
    }
}

@MainActor
struct SavedSpotsTests {
    private let bagel = Category.bagel
    private let dec13 = Date(timeIntervalSince1970: 1_797_163_200) // 2026-12-13 12:00 UTC

    private func withStore(_ body: (SavedSpotsStore, UserDefaults) throws -> Void) throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        try body(SavedSpotsStore(defaults: defaults), defaults)
    }

    @Test func savesOnceWithALocalNicknameAndSurvivesRestart() throws {
        try withStore { store, defaults in
            let spot = try #require(store.save(placeID: "ChIJ1", food: bagel, now: dec13))
            #expect(spot.nickname.hasPrefix("Bagel · saved "))
            #expect(spot.categoryKey == "bagel")
            store.save(placeID: "ChIJ1", food: .pizza, now: dec13)
            #expect(store.spots.count == 1 && store.spots[0].categoryKey == "bagel")
            store.save(placeID: "ChIJ2", food: nil, now: dec13)
            #expect(store.spots.first?.nickname.hasPrefix("Spot · saved ") == true)

            let restored = SavedSpotsStore(defaults: defaults)
            #expect(restored.spots == store.spots)
        }
    }

    @Test func renameAndRemoveWorkOffline() throws {
        try withStore { store, defaults in
            store.save(placeID: "ChIJ1", food: bagel, now: dec13)
            store.rename(placeID: "ChIJ1", to: "  Leo's\n ")
            #expect(store.spots[0].nickname == "Leo's")
            store.rename(placeID: "ChIJ1", to: "   ")
            #expect(store.spots[0].nickname == "Leo's")
            store.rename(placeID: "ChIJ1", to: String(repeating: "x", count: 90))
            #expect(store.spots[0].nickname.count == SavedSpot.maxNickname)
            store.toggle(placeID: "ChIJ1", food: bagel)
            #expect(store.spots.isEmpty)
            #expect(SavedSpotsStore(defaults: defaults).spots.isEmpty)
        }
    }

    @Test func replacedIDsSwapInPlaceAndDeduplicate() throws {
        try withStore { store, _ in
            store.save(placeID: "old", food: bagel, now: dec13)
            store.save(placeID: "other", food: nil, now: dec13)
            let later = dec13.addingTimeInterval(400 * 24 * 3600)
            #expect(store.spot(placeID: "old")?.needsIDRefresh(now: later) == true)
            store.verified(placeID: "old", currentID: "new", now: later)
            #expect(store.spot(placeID: "new")?.nickname.hasPrefix("Bagel") == true)
            #expect(store.spot(placeID: "new")?.needsIDRefresh(now: later) == false)
            #expect(!store.contains(placeID: "old"))
            store.verified(placeID: "new", currentID: "other", now: later)
            #expect(store.spots.map(\.placeID) == ["other"])
        }
    }

    @Test func corruptedOrForeignStorageIsIgnored() throws {
        try withStore { _, defaults in
            defaults.set(Data([0x00, 0x01]), forKey: SavedSpotsStore.storageKey)
            #expect(SavedSpotsStore(defaults: defaults).spots.isEmpty)
            let json = """
            {"version":1,"spots":[
             {"provider":"google","placeID":"ok","nickname":"A","savedAt":0,"idVerifiedAt":0},
             {"provider":"google","placeID":"ok","nickname":"Dup","savedAt":0,"idVerifiedAt":0},
             {"provider":"apple","placeID":"x","nickname":"B","savedAt":0,"idVerifiedAt":0},
             {"provider":"google","placeID":"../x","nickname":"C","savedAt":0,"idVerifiedAt":0},
             {"provider":"google","placeID":"y","nickname":"","savedAt":0,"idVerifiedAt":0}]}
            """
            defaults.set(Data(json.utf8), forKey: SavedSpotsStore.storageKey)
            #expect(SavedSpotsStore(defaults: defaults).spots.map(\.nickname) == ["A"])
            defaults.set(Data(json.replacingOccurrences(of: #""version":1"#, with: #""version":9"#).utf8),
                         forKey: SavedSpotsStore.storageKey)
            #expect(SavedSpotsStore(defaults: defaults).spots.isEmpty)
        }
    }

    @Test func aHundredSavesNeedNoNetwork() throws {
        try withStore { store, defaults in
            for index in 0..<100 {
                store.save(placeID: "ChIJ\(index)", food: index.isMultiple(of: 2) ? bagel : nil, now: dec13)
            }
            #expect(store.spots.count == 100)
            #expect(SavedSpotsStore(defaults: defaults).spots.count == 100)
            // The store has no transport at all: listing costs zero provider calls.
        }
    }
}

struct PlaceHoursTests {
    private func place(_ hours: String) throws -> Place {
        let json = #"{"id":"ChIJ1","displayName":{"text":"Shop"},"location":{"latitude":40.7,"longitude":-74}"# + hours + "}"
        return try JSONDecoder().decode(Place.self, from: Data(json.utf8))
    }

    @Test func currentHoursWinAndMissingHoursAreUnknown() throws {
        #expect(try place(#","currentOpeningHours":{"openNow":false},"regularOpeningHours":{"openNow":true}"#).openState == .closed)
        #expect(try place(#","currentOpeningHours":{},"regularOpeningHours":{"openNow":true}"#).openState == .open)
        #expect(try place(#","regularOpeningHours":{"openNow":false}"#).openState == .closed)
        #expect(try place("").openState == .unknown)
        #expect(try place("").isOpen == false)
    }

    @Test func newServerFieldsDecodeAndOldOnesStayOptional() throws {
        let decoded = try place(#","reviews":[],"highlightedReview":null,"hoursKnown":false,"attributions":[{"provider":"Acme","providerUri":"https://acme.example"}]"#)
        #expect(decoded.attributions?.first?.provider == "Acme")
        #expect(decoded.hoursKnown == false)
        #expect(decoded.rating == nil && decoded.googleMapsUri == nil)
    }

    @Test func emptyCopyNeverPromisesAWalkingTime() {
        #expect(Category.bagel.noResultsText == "No open bagel spots found nearby.")
        #expect(Category.bec.noResultsText == "No open BEC spots found nearby.")
        #expect(Category(key: "ramen", label: "Ramen").noResultsText == "No open ramen spots found nearby.")
        for food in Category.originals { #expect(!food.noResultsText.contains("15")) }
    }
}
