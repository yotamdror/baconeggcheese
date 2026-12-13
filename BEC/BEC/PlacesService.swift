import Foundation
import CoreLocation

struct PlacesService {
    var client = APIClient()

    /// One food search from an origin. Places without confirmed open hours are dropped.
    func fetch(category: Category, origin: CLLocation) async throws -> [Place] {
        struct Body: Encodable {
            let category: String
            let latitude: Double
            let longitude: Double
        }
        let response = try await client.decode(PlacesResponse.self, from: "places-proxy", body: Body(
            category: category.key,
            latitude: origin.coordinate.latitude,
            longitude: origin.coordinate.longitude
        ))
        return response.places.filter { $0.isOpen }
    }

    static func fetch(category: Category, location: CLLocation) async throws -> [Place] {
        try await PlacesService().fetch(category: category, origin: location)
    }
}
