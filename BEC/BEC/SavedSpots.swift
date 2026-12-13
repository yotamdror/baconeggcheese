import Foundation
import Combine

/// A spot someone saved on this phone. Only the provider's place ID and the
/// person's own words are kept. Never a Google name, address or hours.
struct SavedSpot: Codable, Hashable, Identifiable {
    static let provider = "google"
    static let maxNickname = 40

    var provider: String
    var placeID: String
    var nickname: String
    /// Local food page key when saved from a food answer.
    var categoryKey: String?
    var savedAt: Date
    var idVerifiedAt: Date

    var id: String { provider + ":" + placeID }

    /// Google suggests refreshing stored place IDs older than twelve months.
    func needsIDRefresh(now: Date = Date()) -> Bool {
        now.timeIntervalSince(idVerifiedAt) > 365 * 24 * 60 * 60
    }

    var isValid: Bool {
        provider == Self.provider && GoogleMapsLink.isPlaceID(placeID)
            && (1...Self.maxNickname).contains(nickname.count)
            && nickname.rangeOfCharacter(from: .controlCharacters) == nil
            && (categoryKey.map { Category(key: $0, label: "x").isValid } ?? true)
    }

    /// "Bagel · saved Dec 13", built from local metadata only.
    static func defaultNickname(foodLabel: String?, savedAt: Date) -> String {
        let day = savedAt.formatted(.dateTime.month(.abbreviated).day())
        let food = foodLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefix = (food?.isEmpty == false ? food! : "Spot")
        return String("\(prefix) · saved \(day)".prefix(maxNickname))
    }

    static func cleanNickname(_ value: String) -> String? {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            .components(separatedBy: .controlCharacters).joined()
        guard !trimmed.isEmpty else { return nil }
        return String(trimmed.prefix(maxNickname))
    }
}

/// Versioned on-device list. No accounts, no sync, no provider calls: opening,
/// saving, toggling, renaming and removing all work offline.
@MainActor
final class SavedSpotsStore: ObservableObject {
    static let storageKey = "savedSpots"
    static let version = 1
    static let limit = 200

    @Published private(set) var spots: [SavedSpot] = []
    private let defaults: UserDefaults

    private struct Envelope: Codable {
        var version: Int
        var spots: [SavedSpot]
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        guard let data = defaults.data(forKey: Self.storageKey),
              let envelope = try? JSONDecoder().decode(Envelope.self, from: data),
              envelope.version == Self.version else { return }
        var seen = Set<String>()
        for spot in envelope.spots where spot.isValid && seen.insert(spot.id).inserted {
            spots.append(spot)
        }
        spots = Array(spots.prefix(Self.limit))
    }

    func contains(placeID: String) -> Bool {
        spots.contains { $0.placeID == placeID }
    }

    func spot(placeID: String) -> SavedSpot? {
        spots.first { $0.placeID == placeID }
    }

    /// Saves with a one-tap default nickname. Saving again keeps the first entry.
    @discardableResult
    func save(placeID: String, food: Category?, now: Date = Date()) -> SavedSpot? {
        if let existing = spot(placeID: placeID) { return existing }
        let spot = SavedSpot(
            provider: SavedSpot.provider,
            placeID: placeID,
            nickname: SavedSpot.defaultNickname(foodLabel: food?.label, savedAt: now),
            categoryKey: food?.key,
            savedAt: now,
            idVerifiedAt: now
        )
        guard spot.isValid, spots.count < Self.limit else { return nil }
        spots.insert(spot, at: 0)
        persist()
        return spot
    }

    func toggle(placeID: String, food: Category?, now: Date = Date()) {
        if contains(placeID: placeID) {
            remove(placeID: placeID)
        } else {
            save(placeID: placeID, food: food, now: now)
        }
    }

    func remove(placeID: String) {
        spots.removeAll { $0.placeID == placeID }
        persist()
    }

    func rename(placeID: String, to nickname: String) {
        guard let clean = SavedSpot.cleanNickname(nickname),
              let index = spots.firstIndex(where: { $0.placeID == placeID }) else { return }
        spots[index].nickname = clean
        persist()
    }

    /// Records a successful lookup. A replaced ID is swapped in place; if the new
    /// ID is already saved, the older duplicate is dropped.
    func verified(placeID: String, currentID: String, now: Date = Date()) {
        guard GoogleMapsLink.isPlaceID(currentID),
              let index = spots.firstIndex(where: { $0.placeID == placeID }) else { return }
        if currentID != placeID, let duplicate = spots.firstIndex(where: { $0.placeID == currentID }) {
            spots[duplicate].idVerifiedAt = now
            spots.remove(at: index)
        } else {
            spots[index].placeID = currentID
            spots[index].idVerifiedAt = now
        }
        persist()
    }

    private func persist() {
        let envelope = Envelope(version: Self.version, spots: spots)
        defaults.set(try? JSONEncoder().encode(envelope), forKey: Self.storageKey)
    }
}
