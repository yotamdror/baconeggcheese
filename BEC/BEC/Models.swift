import Foundation
import CoreLocation

struct Category: Codable, Hashable, Identifiable {
    let key: String
    let label: String
    var id: String { key }

    static let bec = Category(key: "bec", label: "BEC")
    static let bagel = Category(key: "bagel", label: "Bagel")
    static let pizza = Category(key: "pizza", label: "Pizza")
    static let originals: [Category] = [.bec, .bagel, .pizza]

    var isValid: Bool {
        (1...64).contains(key.utf8.count)
            && key.range(of: #"^[a-z0-9]+(-[a-z0-9]+)*\z"#, options: .regularExpression) != nil
            && (1...64).contains(label.count)
            && !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && label.rangeOfCharacter(from: .controlCharacters) == nil
    }

    var iconName: String? {
        Self.originals.contains(self) ? "\(key)-icon" : nil
    }

    var moreLabel: String {
        switch self {
        case .bagel: return "bagels"
        case .bec:   return "BEC"
        default:     return label.lowercased()
        }
    }

    var loadingText: String {
        switch self {
        case .pizza: return "triangulating nearest cheese situation…"
        case .bagel: return "locating acceptable schmear within striking distance…"
        case .bec:   return "sniffing out the nearest egg situation…"
        default:     return "looking for \(label.lowercased())…"
        }
    }

    /// "bagel", "pizza", "BEC" or a personal food in lower case.
    var spotLabel: String {
        switch self {
        case .bec: return "BEC"
        case .bagel: return "bagel"
        default: return label.lowercased()
        }
    }

    // The custom radius is straight-line distance and built-in Text Search only
    // biases toward it, so never promise a particular walking time here.
    var noResultsText: String {
        "No open \(spotLabel) spots found nearby."
    }

    static let searchFailedText = "Couldn’t check right now. Try again in a minute."
}

struct PlacesResponse: Decodable {
    let places: [Place]
}

struct Place: Decodable, Identifiable {
    let id: String
    let displayName: DisplayName
    let formattedAddress: String?
    let location: Coordinates
    let rating: Double?
    let googleMapsUri: String?
    let hoursLabel: String?
    let currentOpeningHours: Hours?
    let regularOpeningHours: Hours?
    let highlightedReview: Review?
    let reviews: [Review]?
    /// Third-party credits Google returns with this place. Shown with its content.
    let attributions: [ProviderAttribution]?
    /// spot-proxy only: false when neither current nor regular hours exist.
    let hoursKnown: Bool?

    var name: String { displayName.text }

    enum OpenState: Equatable { case open, closed, unknown }

    /// Explicit current hours win, even over regular hours that say open.
    /// Regular hours fill in only when current status is missing.
    var openState: OpenState {
        if let now = currentOpeningHours?.openNow { return now ? .open : .closed }
        if let regular = regularOpeningHours?.openNow { return regular ? .open : .closed }
        return .unknown
    }

    var isOpen: Bool { openState == .open }

    func walkingMinutes(from user: CLLocation) -> Int {
        let dest = CLLocation(latitude: location.latitude, longitude: location.longitude)
        return max(1, Int((user.distance(from: dest) / 80.0).rounded()))
    }

    func bearing(from user: CLLocation) -> Double {
        let lat1 = user.coordinate.latitude  * .pi / 180
        let lat2 = location.latitude          * .pi / 180
        let dLon = (location.longitude - user.coordinate.longitude) * .pi / 180
        let y = sin(dLon) * cos(lat2)
        let x = cos(lat1) * sin(lat2) - sin(lat1) * cos(lat2) * cos(dLon)
        return (atan2(y, x) * 180 / .pi + 360).truncatingRemainder(dividingBy: 360)
    }

    func cardinalDirection(from user: CLLocation) -> String {
        let b = bearing(from: user)
        if LocationManager.isInManhattan(user) {
            // Subtract 29° to align Manhattan's grid: uptown ≈ true bearing 29° (NNE) → grid 0°
            let g = (b - 29 + 360).truncatingRemainder(dividingBy: 360)
            switch g {
            case 315..<360, 0..<45: return "uptown"
            case 45..<135:          return "crosstown"
            case 135..<225:         return "downtown"
            default:                return "crosstown"
            }
        }
        switch b {
        case 22.5..<67.5:   return "northeast"
        case 67.5..<112.5:  return "east"
        case 112.5..<157.5: return "southeast"
        case 157.5..<202.5: return "south"
        case 202.5..<247.5: return "southwest"
        case 247.5..<292.5: return "west"
        case 292.5..<337.5: return "northwest"
        default:            return "north"
        }
    }

    struct DisplayName: Decodable { let text: String }
    struct Coordinates: Decodable { let latitude: Double; let longitude: Double }
    struct Hours: Decodable { let openNow: Bool? }
    struct Review: Decodable { let text: String; let author: String }
}
