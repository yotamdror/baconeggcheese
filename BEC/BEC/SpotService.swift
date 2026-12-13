import Foundation
import CoreLocation

/// A business someone searched for by name. Transient: shown, never stored.
struct SpotCandidate: Decodable, Identifiable, Equatable {
    let placeId: String
    let name: String
    let address: String
    let latitude: Double
    let longitude: Double
    var attributions: [ProviderAttribution]?

    var id: String { placeId }
    var location: CLLocation { CLLocation(latitude: latitude, longitude: longitude) }

    var isUsable: Bool {
        GoogleMapsLink.isPlaceID(placeId) && !name.isEmpty
            && latitude.isFinite && longitude.isFinite && abs(latitude) <= 90 && abs(longitude) <= 180
    }
}

/// spot-proxy: one Text Search Pro per submitted query, one Place Details per pick.
struct SpotService {
    var client = APIClient()

    func find(_ query: String, near origin: CLLocation) async throws -> [SpotCandidate] {
        struct Body: Encodable {
            let action = "find"
            let query: String
            let latitude: Double
            let longitude: Double
        }
        struct Response: Decodable { let results: [SpotCandidate] }
        let response = try await client.decode(Response.self, from: "spot-proxy", body: Body(
            query: query,
            latitude: origin.coordinate.latitude,
            longitude: origin.coordinate.longitude
        ))
        return Array(response.results.filter(\.isUsable).prefix(5))
    }

    /// Fresh details for one ID. `refresh` asks the server to confirm an old
    /// saved ID first; the returned place may carry a replacement ID.
    func details(placeID: String, refresh: Bool = false) async throws -> Place {
        struct Body: Encodable {
            let action = "details"
            let placeId: String
            let refresh: Bool?
        }
        struct Response: Decodable { let place: Place }
        guard GoogleMapsLink.isPlaceID(placeID) else { throw APIError.notFound }
        let response = try await client.decode(Response.self, from: "spot-proxy", body: Body(
            placeId: placeID, refresh: refresh ? true : nil
        ))
        guard GoogleMapsLink.isPlaceID(response.place.id),
              refresh || response.place.id == placeID else { throw APIError.invalidResponse }
        return response.place
    }
}
