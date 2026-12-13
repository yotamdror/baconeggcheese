import Foundation
import CoreLocation

struct GeocodeResult: Decodable, Identifiable, Equatable {
    let name: String
    let address: String
    let latitude: Double
    let longitude: Double
    var placeId: String?
    var attributions: [ProviderAttribution]?

    var id: String { placeId ?? "\(latitude),\(longitude)" }
    var location: CLLocation { CLLocation(latitude: latitude, longitude: longitude) }
    var label: String { name.isEmpty ? address : name }

    var isUsable: Bool {
        latitude.isFinite && longitude.isFinite && abs(latitude) <= 90 && abs(longitude) <= 180
            && !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var manualOrigin: ManualOrigin {
        ManualOrigin(label: label, latitude: latitude, longitude: longitude, placeID: placeId)
    }
}

struct GeocodeService {
    var client = APIClient()

    /// One Text Search per explicit submit. No typing-pause lookups.
    func search(_ query: String) async throws -> [GeocodeResult] {
        struct Body: Encodable { let query: String }
        struct Response: Decodable { let results: [GeocodeResult] }
        let response = try await client.decode(Response.self, from: "geocode-proxy", body: Body(query: query))
        return Array(response.results.filter(\.isUsable).prefix(5))
    }

    static func fetch(query: String) async throws -> [GeocodeResult] {
        try await GeocodeService().search(query)
    }
}
