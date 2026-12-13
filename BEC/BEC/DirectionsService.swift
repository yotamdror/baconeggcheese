import Foundation
import CoreLocation
import UIKit

struct DirectionsResult: Equatable {
    let durationMinutes: Int
    let blockDescription: String
    var warnings: [String] = []
    var copyrights: String = ""
    /// Short-lived signed envelope that lets the map draw this exact route
    /// without a second Directions request. Sensitive: never logged or stored.
    var routeToken: String?
}

struct DirectionsService {
    var client = APIClient()

    /// One walking route (directions-proxy v2).
    func route(from origin: CLLocation, to destination: Place) async throws -> DirectionsResult {
        struct Body: Encodable {
            let version = 2
            let originLat, originLng, destLat, destLng: Double
        }
        struct Response: Decodable {
            let durationMinutes: Int
            let blockDescription: String
            let warnings: [String]?
            let copyrights: String?
            let routeToken: String?
        }
        let result = try await client.decode(Response.self, from: "directions-proxy", body: Body(
            originLat: origin.coordinate.latitude,
            originLng: origin.coordinate.longitude,
            destLat: destination.location.latitude,
            destLng: destination.location.longitude
        ))
        guard result.durationMinutes > 0 else { throw APIError.invalidResponse }
        return DirectionsResult(
            durationMinutes: result.durationMinutes,
            blockDescription: result.blockDescription,
            warnings: (result.warnings ?? []).filter { !$0.isEmpty }.prefix(3).map { String($0.prefix(300)) },
            copyrights: String((result.copyrights ?? "").prefix(200)),
            routeToken: result.routeToken.flatMap { $0.utf8.count <= 16_384 ? $0 : nil }
        )
    }

    static func fetch(origin: CLLocation, destination: Place) async -> DirectionsResult? {
        try? await DirectionsService().route(from: origin, to: destination)
    }
}

/// One Static Maps tile (maps-proxy v2). Never asks for a route of its own:
/// with a token it draws that route, without one it shows markers only.
struct MapPreviewService {
    var client = APIClient()

    func image(from origin: CLLocation, to destination: Place, colorHex: String,
               routeToken: String?) async throws -> UIImage {
        struct Body: Encodable {
            let version = 2
            let originLat, originLng, destLat, destLng: Double
            let colorHex: String
            let routeToken: String?
        }
        let (data, response) = try await client.post("maps-proxy", body: Body(
            originLat: origin.coordinate.latitude,
            originLng: origin.coordinate.longitude,
            destLat: destination.location.latitude,
            destLng: destination.location.longitude,
            colorHex: colorHex,
            routeToken: routeToken
        ))
        guard response.mimeType?.hasPrefix("image/") == true, data.count <= 4 * 1024 * 1024,
              let image = UIImage(data: data) else { throw APIError.invalidResponse }
        return image
    }
}
