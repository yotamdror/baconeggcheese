import Foundation
import CoreLocation
import UIKit
import Combine

/// The one owner of a food page's paid work: one search per settled origin,
/// at most one route per selection, and a map tile only when the drawer opens.
/// Late replies for an old origin or an old selection are dropped.
@MainActor
final class FoodPageModel: ObservableObject {
    enum Phase: Equatable {
        case loading
        case loaded
        case empty
        case failed(APIError?)
    }

    enum RouteState: Equatable {
        /// No route requested. Minutes are a straight-line estimate.
        case idle
        case pending
        case ready(DirectionsResult)
        /// Keep the estimate. Never request another route to repair it.
        case failed
    }

    enum PreviewState {
        case idle
        case loading
        case ready(UIImage)
        /// Keep the address and the walking-directions link instead.
        case unavailable
    }

    struct Services {
        var places = PlacesService()
        var directions = DirectionsService()
        var maps = MapPreviewService()

        static func using(_ transport: HTTPTransport) -> Services {
            let client = APIClient(transport: transport)
            return Services(places: PlacesService(client: client),
                            directions: DirectionsService(client: client),
                            maps: MapPreviewService(client: client))
        }
    }

    private struct SearchKey: Equatable {
        let generation: Int
        let retry: Int
    }

    private struct RouteKey: Equatable {
        let generation: Int
        let placeID: String
    }

    /// Wait this long after a swipe before searching, in case it keeps going.
    static let swipeDelay: Duration = .milliseconds(250)
    /// Re-check opening hours when a page comes back after this long.
    static let refreshAfter: TimeInterval = 60
    /// Route tokens live five minutes on the server. Stop sending them a bit early.
    static let tokenLifetime: TimeInterval = 270

    let category: Category
    @Published private(set) var phase: Phase = .loading
    @Published private(set) var places: [Place] = []
    @Published private(set) var selectedID: String?
    @Published private(set) var route: RouteState = .idle
    @Published private(set) var preview: PreviewState = .idle
    @Published private(set) var origin: Origin?
    @Published private(set) var retry = 0
    /// After a 429, the Try again button waits until this time.
    @Published private(set) var retryAvailableAt: Date?

    private let services: Services
    private let now: () -> Date
    private var completedKey: SearchKey?
    private var completedAt = Date.distantPast
    private var failedKey: SearchKey?
    private var quietUntil = Date.distantPast
    private var inFlight: (key: SearchKey, task: Task<Void, Never>)?
    private var routeKey: RouteKey?
    private var routeTask: Task<Void, Never>?
    private var routeReceivedAt: Date?
    private var previewKey: String?

    init(category: Category, services: Services = Services(), now: @escaping () -> Date = { Date() }) {
        self.category = category
        self.services = services
        self.now = now
    }

    var current: Place? {
        if let selectedID, let place = places.first(where: { $0.id == selectedID }) { return place }
        return places.first
    }

    // MARK: Search

    /// Call from the page's task while it is the visible tab in the foreground.
    /// SwiftUI cancels that task on a swipe, backgrounding or a new origin.
    func activate(origin: Origin, delay: Duration = .zero) async {
        if origin != self.origin { invalidate(for: origin) }
        let key = SearchKey(generation: origin.generation, retry: retry)
        if isFresh(key) { return }
        // Join work already under way, unless it was cancelled (the page went
        // inactive mid-search): joining that would leave the page loading.
        if let inFlight, inFlight.key == key, !inFlight.task.isCancelled {
            await inFlight.task.value
            return
        }
        if delay > .zero {
            do { try await Task.sleep(for: delay) } catch { return }
        }
        // Check again before spending: another activation may have finished.
        guard !Task.isCancelled, self.origin == origin, !isFresh(key) else { return }
        if let inFlight, inFlight.key == key, !inFlight.task.isCancelled {
            await inFlight.task.value
            return
        }
        let task = Task { await self.search(key: key, origin: origin) }
        inFlight = (key, task)
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
        if inFlight?.task == task { inFlight = nil }
    }

    /// A deliberate retry after a failure. The page's task id includes `retry`.
    func retrySearch() {
        retry += 1
    }

    /// A finished answer stays for a minute. A failure is not repeated by
    /// swiping back; it waits for the cooldown or a deliberate retry.
    private func isFresh(_ key: SearchKey) -> Bool {
        (completedKey == key && now().timeIntervalSince(completedAt) < Self.refreshAfter)
            || (failedKey == key && now() < quietUntil)
    }

    private func invalidate(for origin: Origin) {
        inFlight?.task.cancel()
        inFlight = nil
        routeTask?.cancel()
        routeTask = nil
        routeKey = nil
        routeReceivedAt = nil
        previewKey = nil
        self.origin = origin
        places = []
        selectedID = nil
        route = .idle
        preview = .idle
        completedKey = nil
        failedKey = nil
        retryAvailableAt = nil
        phase = .loading
    }

    private func search(key: SearchKey, origin: Origin) async {
        // A refresh at the same origin keeps the answer on screen until it lands.
        if completedKey?.generation != key.generation || phase != .loaded { phase = .loading }
        do {
            let result = try await services.places.fetch(category: category, origin: origin.location)
            guard !Task.isCancelled, self.origin == origin else { return }
            places = result
            if let selectedID, !result.contains(where: { $0.id == selectedID }) {
                self.selectedID = nil
                preview = .idle
                previewKey = nil
            }
            phase = result.isEmpty ? .empty : .loaded
            failedKey = nil
            retryAvailableAt = nil
            completedKey = key
            completedAt = now()
            if let place = current, origin.routesEagerly { startRoute(to: place, from: origin) }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, self.origin == origin else { return }
            places = []
            selectedID = nil
            route = .idle
            preview = .idle
            let apiError = error as? APIError
            var cooldown = Self.refreshAfter
            retryAvailableAt = nil
            if case .throttled(let seconds) = apiError {
                let wait = TimeInterval(min(max(seconds ?? 60, 1), 3600))
                cooldown = max(cooldown, wait)
                retryAvailableAt = now().addingTimeInterval(wait)
            }
            failedKey = key
            quietUntil = now().addingTimeInterval(cooldown)
            phase = .failed(apiError)
        }
    }

    // MARK: Selection and route

    /// Choosing a listed alternative. Never searches again.
    func select(_ place: Place) {
        guard let origin, places.contains(where: { $0.id == place.id }) else { return }
        selectedID = place.id
        preview = .idle
        previewKey = nil
        if origin.routesEagerly {
            startRoute(to: place, from: origin)
        } else {
            routeTask?.cancel()
            routeTask = nil
            routeKey = nil
            routeReceivedAt = nil
            route = .idle
        }
    }

    private func startRoute(to place: Place, from origin: Origin) {
        let key = RouteKey(generation: origin.generation, placeID: place.id)
        // Pending, ready or failed for this exact walk: reuse, never repeat.
        if routeKey == key { return }
        routeTask?.cancel()
        routeKey = key
        routeReceivedAt = nil
        route = .pending
        let directions = services.directions
        routeTask = Task {
            let result = try? await directions.route(from: origin.location, to: place)
            guard !Task.isCancelled, self.routeKey == key else { return }
            if let result {
                self.route = .ready(result)
                self.routeReceivedAt = self.now()
            } else {
                self.route = .failed
            }
        }
    }

    /// Routed minutes for the selected walk, otherwise a labelled estimate.
    func walk(to place: Place) -> (minutes: Int, approximate: Bool) {
        guard let origin else { return (1, true) }
        if let result = routeResult(for: place) { return (result.durationMinutes, false) }
        return (place.walkingMinutes(from: origin.location), true)
    }

    func routeResult(for place: Place) -> DirectionsResult? {
        guard let origin, routeKey == RouteKey(generation: origin.generation, placeID: place.id),
              case .ready(let result) = route else { return nil }
        return result
    }

    var isRoutePending: Bool { route == .pending }

    /// Test and preview hook: wait for the current route request, if any.
    func waitForRoute() async {
        await routeTask?.value
    }

    // MARK: Map preview

    /// Call only from a task that exists while this page is active and its
    /// drawer is expanded. Waits for a pending route rather than asking twice.
    func loadPreview(colorHex: String) async {
        guard let origin, let place = current else { return }
        let key = "\(origin.generation)|\(place.id)|\(colorHex)"
        if previewKey == key {
            switch preview {
            case .ready, .unavailable, .loading: return
            case .idle: break
            }
        }
        previewKey = key
        preview = .loading
        // Brooklyn, manual origins and alternates outside Manhattan get their
        // one route here, because someone asked to see it.
        startRoute(to: place, from: origin)
        await routeTask?.value
        guard !Task.isCancelled, previewKey == key else {
            if previewKey == key { preview = .idle }
            return
        }
        var token: String?
        if let result = routeResult(for: place), let received = routeReceivedAt,
           now().timeIntervalSince(received) < Self.tokenLifetime {
            token = result.routeToken
        }
        do {
            let image = try await services.maps.image(from: origin.location, to: place,
                                                      colorHex: colorHex, routeToken: token)
            guard previewKey == key else { return }
            preview = .ready(image)
        } catch is CancellationError {
            if previewKey == key { preview = .idle }
        } catch {
            guard previewKey == key else { return }
            preview = .unavailable
        }
    }
}

#if DEBUG
extension FoodPageModel {
    /// Previews only: show fixed places without touching the network.
    static func preview(_ category: Category, places: [Place], origin: Origin) -> FoodPageModel {
        let model = FoodPageModel(category: category)
        model.origin = origin
        model.places = places
        model.phase = places.isEmpty ? .empty : .loaded
        return model
    }
}
#endif
