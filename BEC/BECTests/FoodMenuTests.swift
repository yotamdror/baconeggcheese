import Foundation
import Testing
@testable import BEC

@MainActor
struct FoodMenuTests {
    private let dumplings = Category(key: "dumplings", label: "Dumplings")

    private func withMenu(_ body: (FoodMenu, UserDefaults) throws -> Void) throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        try body(FoodMenu(defaults: defaults), defaults)
    }

    @Test func addsOnceAndRestoresOnLaunch() throws {
        try withMenu { menu, defaults in
            #expect(menu.foods == Category.originals)
            menu.select(dumplings)
            menu.select(Category(key: "dumplings", label: "Dumpling"))
            #expect(menu.foods == Category.originals + [dumplings])
            #expect(menu.selected == FoodTab(category: dumplings))
            #expect(dumplings.accentHex == "FFDA48")

            let restored = FoodMenu(defaults: defaults)
            #expect(restored.foods == menu.foods)
            #expect(restored.selected.category == .bec)
            restored.select(dumplings)
            restored.remove(dumplings)
            restored.remove(.pizza)
            #expect(restored.selected.category == .bec)
            #expect(FoodMenu(defaults: defaults).foods == Category.originals)
        }
    }

    @Test func scrollingKeepsAUniqueTabAndVisibleDotPerSelection() throws {
        try withMenu { menu, _ in
            #expect(menu.tabs.map(\.category) == [.pizza, .bec, .bagel, .pizza, .bec])
            for index in 0..<30 {
                let food = Category(key: "food-\(index)", label: "Food \(index)")
                menu.select(food)
                #expect(menu.tabs.first == FoodTab(category: food, wraps: true))
                #expect(menu.tabs.last == FoodTab(category: .bec, wraps: true))
                #expect(Set(menu.tabs).count == menu.foods.count + 2)
            }
            for food in menu.foods {
                menu.select(food)
                #expect(menu.visibleDots.count == 7)
                #expect(menu.visibleDots.contains(food))
            }
        }
    }

    @Test func invalidOrStaleStorageCannotRemoveOrDuplicateOriginals() throws {
        try withMenu { _, defaults in
            let saved = [Category(key: "../bad", label: "Broken"), .pizza,
                         Category(key: "bagel", label: "Old"), dumplings, dumplings]
            defaults.set(try JSONEncoder().encode(saved), forKey: "personalFoods")
            let restored = FoodMenu(defaults: defaults)
            #expect(restored.foods == Category.originals + [dumplings])
            defaults.set(Data([0x00]), forKey: "personalFoods")
            #expect(FoodMenu(defaults: defaults).foods == Category.originals)
        }
    }

    @Test func restrictsImagesToTheExpectedFoodAndBucket() {
        let project = "zpstulodssnymskvjuya.supabase.co"
        let path = "/storage/v1/object/public/food-art/v1/dumplings/approved.png"
        let url = "https://\(project)\(path)"
        #expect(FoodCatalog.artworkURL(url, for: "dumplings")?.absoluteString == url)
        #expect(FoodCatalog.artworkURL(url, for: "ramen") == nil)
        for bad in ["http://\(project)\(path)", "https://other.example\(path)",
                    "https://user@\(project)\(path)", "https://\(project)/other/test.png",
                    url + "?a=1", url + "#a", url + "/../bad.png",
                    url.replacingOccurrences(of: "approved", with: "%2e%2e%2fother")] {
            #expect(FoodCatalog.artworkURL(bad, for: "dumplings") == nil)
        }
    }

    @Test func unknownHoursAndErrorsAreNotOpenMatches() throws {
        let payload = #"{"id":"1","displayName":{"text":"Shop"},"location":{"latitude":40,"longitude":-74}}"#
        let shop = try JSONDecoder().decode(Place.self, from: Data(payload.utf8))
        #expect(!shop.isOpen)
        #expect(throws: DecodingError.self) {
            try JSONDecoder().decode(PlacesResponse.self, from: Data(#"{"error":"failed"}"#.utf8))
        }
    }
}
