import Foundation
import CoreLocation

/// A place someone typed and picked in "Search near". Kept in memory for this
/// session only. Its coordinates come from Google, so the Manhattan polygon,
/// compass and grid-block logic never run on it.
struct ManualOrigin: Equatable {
    let label: String
    let latitude: Double
    let longitude: Double
    var placeID: String?

    var location: CLLocation { CLLocation(latitude: latitude, longitude: longitude) }

    /// Same pick within a few metres: no new search.
    func isSamePlace(as other: ManualOrigin) -> Bool {
        if let placeID, placeID == other.placeID { return true }
        return location.distance(from: other.location) < 25
    }
}

/// Where searches start. `generation` changes whenever the origin does, so
/// places, routes, previews and late replies can be keyed and discarded.
struct Origin: Equatable {
    enum Source: Equatable {
        case device
        case manual(ManualOrigin)
    }

    let source: Source
    let location: CLLocation
    let generation: Int

    static func device(_ location: CLLocation, generation: Int) -> Origin {
        Origin(source: .device, location: location, generation: generation)
    }

    static func manual(_ manual: ManualOrigin, generation: Int) -> Origin {
        Origin(source: .manual(manual), location: manual.location, generation: generation)
    }

    var isManual: Bool {
        if case .manual = source { return true }
        return false
    }

    var manual: ManualOrigin? {
        if case .manual(let value) = source { return value }
        return nil
    }

    /// Polygon checks, the live compass and grid blocks need a real device fix.
    var usesDeviceGeometry: Bool { !isManual }

    /// Only a device fix inside Manhattan refines the walk with a route up
    /// front. Everyone else gets the estimate until a preview is opened.
    var routesEagerly: Bool {
        usesDeviceGeometry && LocationManager.isInManhattan(location)
    }

    static func == (lhs: Origin, rhs: Origin) -> Bool {
        lhs.generation == rhs.generation && lhs.source == rhs.source
            && lhs.location.coordinate.latitude == rhs.location.coordinate.latitude
            && lhs.location.coordinate.longitude == rhs.location.coordinate.longitude
    }
}

/// Google Maps URLs need no API key and make no extra Directions request.
enum GoogleMapsLink {
    static func walking(destinationName: String?, latitude: Double, longitude: Double,
                        placeID: String?, origin: ManualOrigin?) -> URL? {
        var components = URLComponents(string: "https://www.google.com/maps/dir/")!
        let coordinates = Self.coordinates(latitude, longitude)
        var items = [
            URLQueryItem(name: "api", value: "1"),
            URLQueryItem(name: "travelmode", value: "walking"),
        ]
        let name = destinationName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        items.append(URLQueryItem(name: "destination", value: name.isEmpty ? coordinates : name))
        if let placeID, Self.isPlaceID(placeID) {
            items.append(URLQueryItem(name: "destination_place_id", value: placeID))
        } else if !name.isEmpty {
            // Without an ID a name alone could pick the wrong branch.
            items[items.count - 1] = URLQueryItem(name: "destination", value: coordinates)
        }
        // A live GPS origin is left out so Maps uses the phone's own position.
        if let origin {
            items.append(URLQueryItem(name: "origin", value: Self.coordinates(origin.latitude, origin.longitude)))
        }
        // Encode everything but unreserved characters so names with + or & survive.
        components.percentEncodedQueryItems = items.map {
            URLQueryItem(name: $0.name, value: $0.value?.addingPercentEncoding(withAllowedCharacters: Self.unreserved))
        }
        return components.url
    }

    private static let unreserved = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~,")

    static func coordinates(_ latitude: Double, _ longitude: Double) -> String {
        String(format: "%.6f,%.6f", latitude, longitude)
    }

    static func isPlaceID(_ value: String) -> Bool {
        (1...512).contains(value.utf8.count)
            && value.range(of: #"^[A-Za-z0-9_-]+\z"#, options: .regularExpression) != nil
    }
}
